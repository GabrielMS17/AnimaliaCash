// Atendimentos: cada procedimento realizado ou agendado, com data, valor cobrado e forma de pagamento.
// Tabela e funções em supabase/atendimentos.sql.
import { supabase } from '../supabase';
import { stockRpcError } from './stockService';

export const STATUS_LABEL = { agendado: 'Agendado', realizado: 'Realizado', cancelado: 'Cancelado' };

const MISSING_CODES = new Set(['PGRST205', 'PGRST202', '42P01', '42883']);

const MISSING_COLUMN = new Set(['42703', 'PGRST204']);

function attendanceError(error) {
  if (MISSING_CODES.has(error?.code)) {
    return new Error('Os atendimentos ainda não foram criados no banco (falta rodar supabase/atendimentos.sql).');
  }
  return stockRpcError(error);
}

/** Data de hoje no fuso do aparelho, no formato do banco (AAAA-MM-DD). */
export function todayISO(date = new Date()) {
  const d = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return d.toISOString().slice(0, 10);
}

export function formatDateBR(iso) {
  if (!iso) return '';
  const [y, m, d] = String(iso).slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
}

const toItems = (items) => items.map((item) => ({ insumo_id: item.insumoId, quantidade: item.quantity }));

export async function registerAttendance({ procedure, date, status, times, value, form, feePercent, commissionPercent, commission, external, patient, notes, items }) {
  const { data, error } = await supabase.rpc('registrar_atendimento', {
    p_procedure_id: procedure.id,
    p_procedure_name: procedure.name,
    p_categoria: procedure.category ?? null,
    p_data: date,
    p_status: status,
    p_quantidade: times,
    p_valor: value,
    p_forma: form || null,
    p_taxa: feePercent ?? null,
    p_paciente: patient || null,
    p_observacao: notes || null,
    p_itens: status === 'realizado' ? toItems(items) : [],
  });
  if (error) throw attendanceError(error);
  // O atendimento já foi gravado: se só estes valores falharem, o Resultado usa os da ficha
  const commissionFields = { comissao_percentual: commissionPercent ?? null, comissao_valor: commission ?? null };
  const save = (fields) => supabase.from('atendimentos').update(fields).eq('id', data);
  let { error: commissionError } = await save({ ...commissionFields, terceirizados_valor: external ?? null });
  if (MISSING_COLUMN.has(commissionError?.code)) ({ error: commissionError } = await save(commissionFields));
  return { id: data, commissionSaved: !commissionError };
}

/** Valor e pagamento definidos ao concluir. Só altera se ainda estiver agendado. */
export async function updateScheduledPayment(id, { value, form, feePercent, commissionPercent, commission }) {
  const changes = { valor_cobrado: value, forma_pagamento: form || null, taxa_percentual: feePercent ?? null, updated_at: new Date().toISOString() };
  if (commission !== undefined) Object.assign(changes, { comissao_percentual: commissionPercent, comissao_valor: commission });
  const { data, error } = await supabase.from('atendimentos').update(changes).eq('id', id).eq('status', 'agendado').select('id');
  if (error) throw attendanceError(error);
  if (data.length === 0) throw new Error('Este atendimento não está mais agendado. Atualize a página.');
}

export async function concludeAttendance({ id, date, items }) {
  const { error } = await supabase.rpc('concluir_atendimento', { p_id: id, p_data: date, p_itens: toItems(items) });
  if (error) throw attendanceError(error);
}

export async function cancelAttendance(id) {
  const { data, error } = await supabase
    .from('atendimentos')
    .update({ status: 'cancelado', updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('status', 'agendado')
    .select('id');
  if (error) throw attendanceError(error);
  if (data.length === 0) throw new Error('Este atendimento não está mais agendado. Atualize a página.');
}

/** Acrescenta um texto à observação de um atendimento (ex: ajuste feito ao concluir). */
export async function appendAttendanceNote(id, currentNote, text) {
  const observacao = [currentNote, text].filter(Boolean).join(' | ');
  const { error } = await supabase.from('atendimentos').update({ observacao, updated_at: new Date().toISOString() }).eq('id', id);
  if (error) throw attendanceError(error);
}

/** Itens baixados do estoque em cada atendimento: Map(atendimentoId -> [{ insumoId, quantity, cost }]). */
export async function fetchAttendanceItems(ids) {
  const result = new Map();
  for (let start = 0; start < ids.length; start += 100) {
    const chunk = ids.slice(start, start + 100);
    // Uma consulta devolve no máximo 1000 linhas e 100 atendimentos passam disso
    const rows = [];
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await supabase
        .from('estoque_movimentos')
        .select('atendimento_id, insumo_id, quantidade, custo_unitario')
        .eq('tipo', 'consumo')
        .in('atendimento_id', chunk)
        .order('id', { ascending: true })
        .range(offset, offset + 999);
      if (error) throw new Error(`Não foi possível ler os itens usados: ${error.message}`);
      rows.push(...data);
      if (data.length < 1000) break;
    }
    rows.forEach((row) => {
      const list = result.get(row.atendimento_id) ?? [];
      const quantity = Math.abs(Number(row.quantidade));
      const existing = list.find((item) => item.insumoId === row.insumo_id);
      // Um mesmo insumo pode sair de mais de um lote: junta numa linha
      if (existing) {
        existing.quantity += quantity;
        existing.cost += quantity * Number(row.custo_unitario || 0);
      } else {
        list.push({ insumoId: row.insumo_id, quantity, cost: quantity * Number(row.custo_unitario || 0) });
      }
      result.set(row.atendimento_id, list);
    });
  }
  return result;
}

/**
 * Atendimentos a partir de uma data (inclui os agendados no futuro).
 * Retorna null se a tabela ainda não existe, para as telas caírem no modo antigo.
 */
export async function fetchAttendances(fromDate) {
  const rows = [];
  let extraColumn = ', terceirizados_valor'; // criada em supabase/seguranca.sql
  for (let offset = 0; ; offset += 1000) {
    const query = () => supabase
      .from('atendimentos')
      .select(`id, procedure_id, procedure_name, categoria, quantidade, data_realizacao, status, valor_cobrado, forma_pagamento, taxa_percentual, comissao_percentual, comissao_valor, paciente, observacao, estoque_baixado, created_at${extraColumn}`)
      .gte('data_realizacao', fromDate)
      .order('data_realizacao', { ascending: true })
      .order('id', { ascending: true })
      .range(offset, offset + 999);
    let { data, error } = await query();
    if (extraColumn && error?.code === '42703') {
      extraColumn = '';
      ({ data, error } = await query());
    }
    if (error) {
      if (MISSING_CODES.has(error.code)) return null;
      throw new Error(`Não foi possível ler os atendimentos: ${error.message}`);
    }
    rows.push(...data);
    if (data.length < 1000) break;
  }
  return rows;
}
