/**
 * Nova promoção / editar promoção. O parceiro escolhe o TIPO (cada um aparece de um jeito
 * para o membro, sem confusão entre "desconto" e "preço final") e vê a prévia na hora.
 */
import React, {useMemo, useState} from 'react';
import {Alert, Pressable, ScrollView, Switch, Text, View} from 'react-native';
import Icon from 'react-native-vector-icons/Ionicons';
import {
  COLORS,
  formatDateBR,
  parseDateBR,
  usePartner,
} from '../PartnerContext';
import {Button, Card, Field, styles as ui} from '../ui';
import PromoCard from '../../components/PromoCard';
import DateField from '../../components/DateField';
import {formatBR, parseBR} from '../../utils/dates';
import PartnerListCard from '../../components/PartnerListCard';
import {BENEFIT_TEXT_MAX, PROMO_KINDS, describePromo, promoKind} from '../../utils/promo';

const ALIASES = {percent: 'PERCENT', fixed: 'AMOUNT_OFF'};
const toNumber = v => Number(String(v ?? '').replace(/\./g, '').replace(',', '.'));
const fromNumber = v => (v == null ? '' : String(v).replace('.', ','));

/** Valida o formulário e monta o corpo da API. Retorna {error} ou {body}. */
export function buildDiscountPayload(form) {
  const name = form.name.trim();
  if (!name) return {error: 'Dê um nome para a promoção.'};
  const kind = ALIASES[form.type] || form.type || 'PERCENT';
  const body = {name, description: form.description.trim() || null, isActive: form.isActive, kind};

  if (kind === 'OTHER') {
    const text = String(form.benefitText || '').trim();
    if (!text) return {error: 'Descreva o benefício (ex.: Leve 3, pague 2).'};
    if (text.length > BENEFIT_TEXT_MAX) return {error: `O benefício tem no máximo ${BENEFIT_TEXT_MAX} letras.`};
    body.benefitText = text;
  } else {
    const value = toNumber(form.value);
    if (!Number.isFinite(value) || value <= 0)
      return {
        error:
          kind === 'PERCENT'
            ? 'Informe o percentual de desconto.'
            : kind === 'AMOUNT_OFF'
              ? 'Informe quanto será descontado (R$).'
              : 'Informe o preço promocional.',
      };
    if (kind === 'PERCENT' && value > 100) return {error: 'O percentual vai até 100%.'};
    if (kind === 'PERCENT') body.percentage = value;
    if (kind === 'AMOUNT_OFF') body.fixedAmount = value;
    if (kind === 'FINAL_PRICE') {
      body.promoPrice = value;
      const orig = String(form.originalPrice || '').trim() ? toNumber(form.originalPrice) : null;
      if (orig != null && (!Number.isFinite(orig) || orig <= value))
        return {error: 'O preço normal precisa ser maior que o preço promocional.'};
      body.originalPrice = orig;
    }
  }

  const validFrom = parseDateBR(form.validFrom);
  const validUntil = parseDateBR(form.validUntil, true);
  if (validFrom === undefined) return {error: 'Data de início inválida (use dd/mm/aaaa).'};
  if (validUntil === undefined) return {error: 'Data de fim inválida (use dd/mm/aaaa).'};
  if (validFrom && validUntil && new Date(validUntil) < new Date(validFrom)) {
    return {error: 'A data de fim é antes do início.'};
  }
  body.validUntil = validUntil;
  if (validFrom) body.validFrom = validFrom;

  // Limite: quantas vezes cada associado pode usar (padrão 1) e quantas existem no total (opcional)
  const per = String(form.perMemberLimit ?? '').trim() === '' ? 1 : Number(form.perMemberLimit);
  if (!Number.isInteger(per) || per < 1 || per > 99) return {error: 'Vezes por associado: de 1 a 99.'};
  body.perMemberLimit = per;
  const totalText = String(form.totalLimit ?? '').trim();
  if (totalText) {
    const total = Number(totalText);
    if (!Number.isInteger(total) || total < 1) return {error: 'Quantidade total inválida.'};
    body.totalLimit = total;
  } else {
    body.totalLimit = null;
  }

  // Prazo da reserva do "Resgatar" (só faz diferença com total disponível)
  body.reservationWindow = RESERVATION_OPTIONS.some(o => o.id === form.reservationWindow) ? form.reservationWindow : '2h';

  // Quem pode usar: todos os associados ou só quem tem os planos escolhidos
  const plans = Array.isArray(form.eligiblePlans) ? form.eligiblePlans : [];
  body.eligiblePlanMonths = plans.length ? [...plans].sort((a, b) => a - b) : null;
  const withinText = String(form.planWithinDays ?? '').trim();
  if (plans.length && withinText) {
    const within = Number(withinText);
    if (!Number.isInteger(within) || within < 1 || within > 3650) return {error: 'Dias desde a assinatura: de 1 a 3650.'};
    body.planWithinDays = within;
  } else {
    body.planWithinDays = null;
  }
  return {body};
}

/** Promoção como ficará, para a prévia (mesmos campos que a API devolve). */
export function previewDiscount(form) {
  const kind = ALIASES[form.type] || form.type;
  const value = toNumber(form.value);
  const ok = Number.isFinite(value) && value > 0;
  const orig = String(form.originalPrice || '').trim() ? toNumber(form.originalPrice) : null;
  return {
    id: 'preview',
    name: form.name.trim() || 'Nome da promoção',
    description: form.description.trim() || null,
    kind,
    percentage: kind === 'PERCENT' && ok ? value : null,
    fixedAmount: kind === 'AMOUNT_OFF' && ok ? value : null,
    promoPrice: kind === 'FINAL_PRICE' && ok ? value : null,
    originalPrice: kind === 'FINAL_PRICE' && Number.isFinite(orig) ? orig : null,
    benefitText: kind === 'OTHER' ? form.benefitText : null,
    validUntil: parseDateBR(form.validUntil, true) || null,
    perMemberLimit: Number(form.perMemberLimit) || 1,
    totalLimit: Number(form.totalLimit) || null,
  };
}

function KindCard({k, active, onPress}) {
  return (
    <Pressable
      testID={`tipo-${k.id}`}
      onPress={onPress}
      accessibilityRole="radio"
      accessibilityState={{selected: active}}
      style={{
        width: '48.5%',
        borderRadius: 12,
        borderWidth: 1.5,
        padding: 10,
        borderColor: active ? COLORS.primary : COLORS.border,
        backgroundColor: active ? COLORS.primarySoft : '#FFFFFF',
      }}>
      <View style={[ui.row, {gap: 6}]}>
        <Icon name={k.icon} size={18} color={active ? COLORS.primaryDark : COLORS.muted} />
        <Text style={{fontWeight: '800', color: active ? COLORS.primaryDark : COLORS.text, flex: 1}}>
          {k.title}
        </Text>
      </View>
      <Text style={{fontSize: 12, color: COLORS.muted, marginTop: 4}}>{k.help}</Text>
      <Text style={{fontSize: 12, fontWeight: '700', color: active ? COLORS.primary : '#94A3B8', marginTop: 4}}>
        Aparece: {k.example}
      </Text>
    </Pressable>
  );
}

export const RESERVATION_OPTIONS = [
  {id: '1h', label: '1 hora'},
  {id: '2h', label: '2 horas'},
  {id: '4h', label: '4 horas'},
  {id: 'day', label: 'Até o fim do dia'},
];

const DEFAULT_PLANS = [
  {months: 1, name: 'Mensal'},
  {months: 3, name: 'Trimestral'},
  {months: 6, name: 'Semestral'},
  {months: 12, name: 'Anual'},
];

function PlanChip({label, active, onPress, testID}) {
  return (
    <Pressable
      onPress={onPress}
      testID={testID}
      accessibilityRole="checkbox"
      accessibilityState={{checked: active}}
      style={{
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 999,
        borderWidth: 1.5,
        borderColor: active ? COLORS.primary : COLORS.border,
        backgroundColor: active ? COLORS.primarySoft : '#FFFFFF',
      }}>
      <Text style={{fontWeight: '700', color: active ? COLORS.primary : COLORS.text}}>{label}</Text>
    </Pressable>
  );
}

export default function DiscountFormScreen({route, navigation}) {
  const {api, partner} = usePartner();
  const existing = route?.params?.discount;
  const existingKind = existing ? promoKind(existing) : 'PERCENT';
  const [form, setForm] = useState({
    name: existing?.name || '',
    description: existing?.description || '',
    type: existingKind,
    value:
      existingKind === 'PERCENT'
        ? fromNumber(existing?.percentage)
        : existingKind === 'AMOUNT_OFF'
          ? fromNumber(existing?.fixedAmount)
          : existingKind === 'FINAL_PRICE'
            ? fromNumber(existing?.promoPrice)
            : '',
    originalPrice: fromNumber(existing?.originalPrice),
    benefitText: existing?.benefitText || '',
    validFrom: existing ? formatDateBR(existing.validFrom) : '',
    validUntil: existing?.validUntil ? formatDateBR(existing.validUntil) : '',
    isActive: existing ? !!existing.isActive : true,
    perMemberLimit: String(existing?.perMemberLimit || 1),
    totalLimit: existing?.totalLimit ? String(existing.totalLimit) : '',
    eligiblePlans: Array.isArray(existing?.eligiblePlanMonths) ? existing.eligiblePlanMonths : [],
    planWithinDays: existing?.planWithinDays ? String(existing.planWithinDays) : '',
    reservationWindow: existing?.reservationWindow || '2h',
  });
  const planOptions = (route?.params?.plans?.length ? route.params.plans : DEFAULT_PLANS).filter(
    (p, i, all) => p.months > 0 && all.findIndex(q => q.months === p.months) === i,
  );
  const togglePlan = months =>
    setForm(f => {
      const has = f.eligiblePlans.includes(months);
      return {...f, eligiblePlans: has ? f.eligiblePlans.filter(m => m !== months) : [...f.eligiblePlans, months]};
    });
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const set = patch => setForm(f => ({...f, ...patch}));
  const setType = type => setForm(f => ({...f, type, value: f.type === type ? f.value : ''}));

  const preview = useMemo(() => previewDiscount(form), [form]);
  const described = describePromo(preview);
  const listPreview = {
    id: 'p',
    name: partner?.name || 'Sua empresa',
    category: partner?.category || '',
    address: partner?.address || '',
    logo: partner?.logo || null,
    badge: described.badge,
  };

  const save = async () => {
    const {error: err, body} = buildDiscountPayload(form);
    if (err) {
      setError(err);
      return;
    }
    setError('');
    setSaving(true);
    try {
      if (existing) await api('PUT', `/partner/discounts/${existing.id}`, body);
      else await api('POST', '/partner/discounts', body);
      navigation.goBack();
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  };

  const remove = () =>
    Alert.alert('Remover promoção?', 'Ela sai do app dos membros. O histórico de uso continua guardado.', [
      {text: 'Cancelar', style: 'cancel'},
      {
        text: 'Remover',
        style: 'destructive',
        onPress: async () => {
          try {
            await api('DELETE', `/partner/discounts/${existing.id}`);
            navigation.goBack();
          } catch (e) {
            setError(e.message);
          }
        },
      },
    ]);

  const kind = form.type;

  return (
    <ScrollView style={ui.screen} contentContainerStyle={ui.content} keyboardShouldPersistTaps="handled">
      <Card>
        <Text style={[ui.label, {fontSize: 15, marginBottom: 10}]}>Que tipo de promoção?</Text>
        <View style={{flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 14}}>
          {PROMO_KINDS.map(k => (
            <KindCard key={k.id} k={k} active={kind === k.id} onPress={() => setType(k.id)} />
          ))}
        </View>

        <Field
          label={kind === 'FINAL_PRICE' ? 'Produto ou serviço' : 'Nome da promoção'}
          placeholder={kind === 'FINAL_PRICE' ? 'Ex.: Ração Gold Premium 20 kg' : 'Ex.: Banho e tosa para membros'}
          value={form.name}
          onChangeText={v => set({name: v})}
          maxLength={120}
          testID="nome"
        />

        {kind === 'PERCENT' ? (
          <Field
            label="Percentual de desconto (%)"
            placeholder="10"
            keyboardType="decimal-pad"
            value={form.value}
            onChangeText={v => set({value: v.replace(/[^\d,]/g, '')})}
            testID="valor"
          />
        ) : null}
        {kind === 'AMOUNT_OFF' ? (
          <Field
            label="Quanto sai do preço (R$)"
            placeholder="15,00"
            keyboardType="decimal-pad"
            value={form.value}
            onChangeText={v => set({value: v.replace(/[^\d,]/g, '')})}
            hint="O membro vê: R$ 15 OFF (desconto sobre o preço)."
            testID="valor"
          />
        ) : null}
        {kind === 'FINAL_PRICE' ? (
          <View style={{flexDirection: 'row', gap: 10}}>
            <Field
              style={{flex: 1}}
              label="Preço normal (opcional)"
              placeholder="89,90"
              keyboardType="decimal-pad"
              value={form.originalPrice}
              onChangeText={v => set({originalPrice: v.replace(/[^\d,]/g, '')})}
              testID="preco-normal"
            />
            <Field
              style={{flex: 1}}
              label="Preço para membros"
              placeholder="69,90"
              keyboardType="decimal-pad"
              value={form.value}
              onChangeText={v => set({value: v.replace(/[^\d,]/g, '')})}
              testID="valor"
            />
          </View>
        ) : null}
        {kind === 'FINAL_PRICE' ? (
          <Text style={[ui.hint, {marginTop: -6, marginBottom: 12}]}>
            É o valor que o membro paga. Com o preço normal, o app mostra "De R$ 89,90 por R$ 69,90".
          </Text>
        ) : null}
        {kind === 'OTHER' ? (
          <Field
            label="Benefício"
            placeholder="Ex.: Leve 3, pague 2 · Brinde · Frete grátis"
            value={form.benefitText}
            onChangeText={v => set({benefitText: v})}
            maxLength={BENEFIT_TEXT_MAX}
            hint={`${form.benefitText.length}/${BENEFIT_TEXT_MAX} · aparece no selo da sua empresa`}
            testID="beneficio"
          />
        ) : null}

        <Field
          label="Detalhes (opcional)"
          placeholder="Regras, dias da semana, produtos…"
          value={form.description}
          onChangeText={v => set({description: v})}
          multiline
          maxLength={1000}
        />
        <View style={{flexDirection: 'row', gap: 10}}>
          <DateField
            style={[ui.field, {flex: 1}]}
            labelStyle={ui.label}
            fieldStyle={{borderColor: '#CBD5E1', borderRadius: 10, paddingHorizontal: 10, minHeight: 46}}
            textStyle={{fontSize: 15}}
            label="Início"
            placeholder="Hoje"
            value={parseBR(form.validFrom)}
            onChange={d => set({validFrom: d ? formatBR(d) : ''})}
            minDate={new Date(new Date().getFullYear() - 1, 0, 1)}
            maxDate={new Date(new Date().getFullYear() + 2, 11, 31)}
            optional
            accent={COLORS.primary}
            testID="promo-inicio"
          />
          <DateField
            style={[ui.field, {flex: 1}]}
            labelStyle={ui.label}
            fieldStyle={{borderColor: '#CBD5E1', borderRadius: 10, paddingHorizontal: 10, minHeight: 46}}
            textStyle={{fontSize: 15}}
            label="Fim (opcional)"
            placeholder="Sem fim"
            value={parseBR(form.validUntil)}
            onChange={d => set({validUntil: d ? formatBR(d) : ''})}
            minDate={parseBR(form.validFrom) || new Date()}
            maxDate={new Date(new Date().getFullYear() + 2, 11, 31)}
            optional
            accent={COLORS.primary}
            testID="promo-fim"
          />
        </View>
        <View style={{flexDirection: 'row', gap: 10}}>
          <Field
            style={{flex: 1}}
            label="Vezes por associado"
            placeholder="1"
            keyboardType="number-pad"
            value={form.perMemberLimit}
            onChangeText={v => set({perMemberLimit: v.replace(/\D/g, '').slice(0, 2)})}
            hint="Cada associado só aproveita isso"
            testID="limite-associado"
          />
          <Field
            style={{flex: 1}}
            label="Total disponível (opcional)"
            placeholder="Sem limite"
            keyboardType="number-pad"
            value={form.totalLimit}
            onChangeText={v => set({totalLimit: v.replace(/\D/g, '').slice(0, 6)})}
            hint={existing?.uses ? `Já entregues: ${existing.uses}. Só pode aumentar.` : 'Ao acabar, some do app sozinha'}
            testID="limite-total"
          />
        </View>
        {String(form.totalLimit || '').trim() ? (
          <>
            <Text style={[ui.label, {marginTop: 4, marginBottom: 4}]}>Quando o associado aperta "Resgatar", segurar por</Text>
            <View style={{flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 6}}>
              {RESERVATION_OPTIONS.map(o => (
                <PlanChip
                  key={o.id}
                  label={o.label}
                  active={form.reservationWindow === o.id}
                  onPress={() => set({reservationWindow: o.id})}
                  testID={`reserva-${o.id}`}
                />
              ))}
            </View>
            <Text style={[ui.muted, {fontSize: 12, marginBottom: 12}]}>
              A unidade fica separada para ele nesse prazo. Se não vier, volta para o estoque sozinha.
            </Text>
          </>
        ) : null}
        <Text style={[ui.label, {marginTop: 4, marginBottom: 8}]}>Quem pode usar</Text>
        <View style={{flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 6}}>
          <PlanChip
            label="Todos os associados"
            active={!form.eligiblePlans.length}
            onPress={() => set({eligiblePlans: [], planWithinDays: ''})}
            testID="plano-todos"
          />
          {planOptions.map(p => (
            <PlanChip
              key={p.months}
              label={`Plano ${p.name}`}
              active={form.eligiblePlans.includes(p.months)}
              onPress={() => togglePlan(p.months)}
              testID={`plano-${p.months}`}
            />
          ))}
        </View>
        {form.eligiblePlans.length ? (
          <Field
            label="Só quem assinou nos últimos (dias) — opcional"
            placeholder="Qualquer data"
            keyboardType="number-pad"
            value={form.planWithinDays}
            onChangeText={v => set({planWithinDays: v.replace(/\D/g, '').slice(0, 4)})}
            hint="Vazio: vale para quem tem o plano, não importa quando assinou. Ex.: 30 = assinou no último mês."
            testID="plano-dias"
          />
        ) : null}
        <Text style={[ui.muted, {fontSize: 12, marginBottom: 12}]}>
          {form.eligiblePlans.length
            ? 'Todos veem a promoção no app, mas só quem tem o plano escolhido consegue usar. Bom para convencer a pessoa a assinar.'
            : 'Qualquer associado com a carteirinha em dia pode usar.'}
        </Text>
        <View style={[ui.row, {justifyContent: 'space-between', marginBottom: 4}]}>
          <View style={{flex: 1}}>
            <Text style={{fontWeight: '700', color: COLORS.text}}>Promoção ativa</Text>
            <Text style={ui.muted}>Desligue para pausar sem apagar.</Text>
          </View>
          <Switch value={form.isActive} onValueChange={v => set({isActive: v})} trackColor={{true: COLORS.primary}} />
        </View>
      </Card>

      {/* Prévia */}
      <Card style={{backgroundColor: '#F1F5F9'}}>
        <Text style={{fontSize: 11, fontWeight: '800', letterSpacing: 0.8, color: COLORS.muted}}>
          COMO O MEMBRO VÊ
        </Text>
        <View style={{marginHorizontal: -16, marginTop: -2}}>
          <PartnerListCard partner={listPreview} disabled />
        </View>
        <View style={{marginTop: 12}} testID="previa-promocao">
          <PromoCard discount={preview} />
        </View>
      </Card>

      {error ? <Text style={[ui.error, {marginBottom: 10, fontSize: 14}]}>{error}</Text> : null}
      <Button
        title={existing ? 'Salvar alterações' : 'Publicar promoção'}
        onPress={save}
        loading={saving}
        testID="salvar"
      />
      {existing ? (
        <Button title="Remover promoção" variant="danger" onPress={remove} style={{marginTop: 10}} />
      ) : null}
    </ScrollView>
  );
}
