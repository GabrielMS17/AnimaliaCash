import { useEffect, useMemo, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { appendAttendanceNote, concludeAttendance, todayISO, updateScheduledPayment } from '../services/attendanceService';
import { fetchLots, formatDateBR, maskDateBR, parseDateBR, procedureStockItems, summarizeLots } from '../services/stockService';
import { PAYMENT_FORMS, resolveFees } from '../services/monthlyResult';
import { fetchBcbMdr } from '../services/bcbTaxas';
import { supabase } from '../supabase';
import { calculateCommission, calculateProcedure, formatBRL, formatDecimal } from '../utils/costCalculations';
import StockItemsEditor, { describeAdjustments, expectedMap, itemsToConsume } from './StockItemsEditor';
import { AppModal, Button, COLORS, ErrorBanner, Field, Input, NumberInput, Select } from './ui';

const FORM_OPTIONS = [{ value: '', label: 'Não informada' }, ...PAYMENT_FORMS.map((item) => ({ value: item.forma, label: item.label }))];

/** Conclui um atendimento agendado: confere o que foi usado e baixa do estoque. */
export default function ConcludeAttendanceModal({ attendance, procedure, insumos, insumosMap, settings, onClose, onDone }) {
  const today = todayISO();
  const times = attendance.quantidade || 1;
  const fichaItems = useMemo(() => (procedure ? procedureStockItems(procedure, insumosMap, times) : []), [procedure, insumosMap, times]);
  const expected = useMemo(() => expectedMap(fichaItems), [fichaItems]);
  const [dateText, setDateText] = useState(formatDateBR(attendance.data_realizacao <= today ? attendance.data_realizacao : today));
  const [items, setItems] = useState(fichaItems);
  const breakdown = useMemo(() => (procedure ? calculateProcedure(procedure, insumosMap, settings).breakdown : null), [procedure, insumosMap, settings]);
  const originalValue = attendance.valor_cobrado == null ? null : Number(attendance.valor_cobrado);
  const [value, setValue] = useState(() => originalValue
    ?? Number(((procedure?.suggestedPrice || breakdown?.suggestedPriceByMargin || 0) * times).toFixed(2)));
  const [form, setForm] = useState(attendance.forma_pagamento ?? '');
  const [clinicFees, setClinicFees] = useState([]);
  const [bcb, setBcb] = useState(null);
  const [stock, setStock] = useState(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    fetchLots()
      .then((lots) => active && setStock(summarizeLots(lots)))
      .catch((error) => active && setErrorMsg(error.message));
    supabase.from('taxas_pagamento').select('bandeira, forma, taxa').then(({ data }) => active && setClinicFees(data ?? []));
    const controller = new AbortController();
    fetchBcbMdr({ signal: controller.signal }).then((result) => active && setBcb(result.rates)).catch(() => {});
    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  // A forma não mudou: vale a taxa gravada no agendamento
  const keepsFee = form === (attendance.forma_pagamento ?? '') && attendance.taxa_percentual != null;
  const formKey = PAYMENT_FORMS.find((item) => item.forma === form)?.key;
  const fee = formKey ? resolveFees(clinicFees, bcb)[formKey] : null;
  const feePercent = keepsFee ? Number(attendance.taxa_percentual) : fee && fee.source !== 'sem taxa' ? fee.used : null;

  const toConsume = itemsToConsume(items);
  const adjustments = describeAdjustments(toConsume, expected, insumosMap);
  const shortage = stock !== null && toConsume.some((item) => (stock.get(item.insumoId)?.available ?? 0) < item.quantity);

  const handleConfirm = async () => {
    let date = null;
    try {
      date = parseDateBR(dateText);
    } catch {
      date = null;
    }
    if (!date) return setErrorMsg('Informe a data no formato DD/MM/AAAA.');
    if (date > today) return setErrorMsg('A data de realização não pode ser futura.');
    setSaving(true);
    setErrorMsg('');
    try {
      // Antes da baixa: se falhar, o atendimento continua agendado
      const changedValue = value !== originalValue;
      if (changedValue || form !== (attendance.forma_pagamento ?? '')) {
        await updateScheduledPayment(attendance.id, {
          value,
          form,
          feePercent,
          ...(changedValue && breakdown ? {
            commissionPercent: breakdown.vetCommissionPercent,
            commission: Number(calculateCommission(breakdown, value, times).toFixed(2)),
          } : {}),
        });
      }
      await concludeAttendance({ id: attendance.id, date, items: toConsume });
      if (adjustments) {
        // A baixa já foi feita; se só a anotação falhar, não desfaz nada
        await appendAttendanceNote(attendance.id, attendance.observacao, `Ajuste na ficha: ${adjustments}`).catch(() => {});
      }
      onDone({ adjusted: Boolean(adjustments) });
    } catch (error) {
      setErrorMsg(error.missing
        ? `Estoque insuficiente, nada foi baixado. ${error.missing
          .map((row) => `${insumosMap.get(row.insumoId)?.name ?? row.insumoId}: precisa de ${formatDecimal(row.needed, 3)}, tem ${formatDecimal(row.available, 3)}`)
          .join('; ')}.`
        : error.message);
      setSaving(false);
    }
    return undefined;
  };

  return (
    <AppModal
      title="Concluir atendimento"
      subtitle={`${attendance.procedure_name}${times > 1 ? ` (${times}x)` : ''} — agendado para ${formatDateBR(attendance.data_realizacao)}${attendance.paciente ? ` · ${attendance.paciente}` : ''}.`}
      maxWidth={680}
      onClose={onClose}
      footer={(
        <View style={styles.footer}>
          <Button label="Cancelar" variant="secondary" onPress={onClose} />
          <Button label={saving ? 'Concluindo…' : 'Concluir e baixar estoque'} onPress={handleConfirm} disabled={saving || stock === null || shortage} />
        </View>
      )}
    >
      <ErrorBanner message={errorMsg} />
      <Field label="Data em que foi realizado" hint="Entra no resultado do mês desta data." style={{ width: 200 }}>
        <Input value={dateText} onChangeText={(text) => setDateText(maskDateBR(text))} keyboardType="number-pad" placeholder="DD/MM/AAAA" maxLength={10} />
      </Field>
      <Field label="Valor cobrado" hint={originalValue != null ? `Agendado por ${formatBRL(originalValue)}` : 'Preço da ficha'} style={{ width: 200 }}>
        <NumberInput min={0} prefix="R$" value={value} onChange={setValue} />
      </Field>
      <Field label="Forma de pagamento" hint={feePercent != null ? `Taxa ${formatDecimal(feePercent, 2)}%` : undefined}>
        <Select value={form} options={FORM_OPTIONS} onChange={setForm} />
      </Field>
      {!procedure && <Text style={styles.warning}>A ficha deste procedimento não existe mais. Adicione abaixo os itens usados, se houver.</Text>}
      <View style={{ gap: 4 }}>
        <Text style={styles.title}>O que foi usado</Text>
        <Text style={styles.note}>Vem da ficha técnica. Ajuste se gastou mais, menos ou outro item.</Text>
      </View>
      <StockItemsEditor items={items} expected={expected} onChange={setItems} insumos={insumos} insumosMap={insumosMap} stock={stock} disabled={saving} />
      {adjustments ? <Text style={styles.note}>Ajuste em relação à ficha: {adjustments}.</Text> : null}
      {shortage && <Text style={styles.danger}>Falta estoque dos itens em vermelho.</Text>}
    </AppModal>
  );
}

const styles = StyleSheet.create({
  footer: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' },
  title: { fontSize: 14, fontWeight: '700', color: COLORS.text },
  note: { fontSize: 12, color: COLORS.muted },
  warning: { fontSize: 13, color: COLORS.warning },
  danger: { fontSize: 13, color: COLORS.danger },
});
