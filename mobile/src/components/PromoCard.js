/**
 * Uma promoção como o membro vê na página da empresa. Cada tipo tem o seu destaque:
 *   % ou R$ de desconto → "20%" / "R$ 10" + "de desconto"
 *   Preço promocional   → "De R$ 89,90" riscado + "R$ 69,90" + "preço final para membros"
 *   Outro benefício     → o texto ("Leve 3, pague 2")
 */
import React from 'react';
import {ActivityIndicator, Pressable, StyleSheet, Text, View} from 'react-native';
import Ionicons from 'react-native-vector-icons/Ionicons';
import {describePromo} from '../utils/promo';
import {F} from '../theme/home';

const ICON = {
  PERCENT: 'pricetag',
  AMOUNT_OFF: 'remove-circle',
  FINAL_PRICE: 'cash',
  OTHER: 'gift',
};

const hhmm = v => new Date(v).toLocaleTimeString('pt-BR', {timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit'});

/**
 * Ações do associado (só quando vem `onReserve`): "Resgatar" reserva uma unidade por um prazo;
 * reservado mostra até quando e "Cancelar"; sem estoque limitado, "Quero usar" abre a carteirinha.
 */
export default function PromoCard({discount: d, accent = '#7C3AED', soft = '#F5F3FF', onReserve, onCancel, onUseCard, busy = false}) {
  const p = describePromo(d);
  // Vem do servidor quando o associado está logado: promoção já aproveitada ou esgotada
  const used =
    d?.unavailableReason !== 'PLAN_REQUIRED' && (d?.available === false || (d?.soldOut && d?.available !== true));
  const until = d?.validUntil
    ? new Date(d.validUntil).toLocaleDateString('pt-BR', {timeZone: 'America/Sao_Paulo'})
    : null;
  return (
    <View style={[styles.card, {borderColor: soft}, used && styles.cardUsed]} testID={`promo-${p.kind}`}>
      <View style={[styles.value, {backgroundColor: soft}]}>
        <Ionicons name={ICON[p.kind]} size={16} color={accent} />
        {p.original ? <Text style={styles.original}>De {p.original}</Text> : null}
        {/* "por" em linha própria: junto do preço, "por R$ 189,90" não cabia e era cortado */}
        {p.kind === 'FINAL_PRICE' ? <Text style={[styles.por, {color: accent}]}>{p.original ? 'por' : 'Por'}</Text> : null}
        <Text
          style={[styles.headline, {color: accent}, p.kind === 'OTHER' && styles.headlineText]}
          numberOfLines={p.kind === 'OTHER' ? 3 : 1}
          adjustsFontSizeToFit
          minimumFontScale={0.6}
          testID="promo-headline">
          {p.headline}
        </Text>
        <Text style={styles.caption}>{p.caption}</Text>
        {p.savings ? (
          <View style={[styles.savings, {backgroundColor: accent}]}>
            <Text style={styles.savingsText}>economize {p.savings}%</Text>
          </View>
        ) : null}
      </View>
      <View style={styles.info}>
        <Text style={styles.name}>{d?.name}</Text>
        {d?.description ? <Text style={styles.desc}>{d.description}</Text> : null}
        {until ? <Text style={styles.until}>Válida até {until}</Text> : null}
        {d?.limitLabel ? (
          <Text style={styles.until} testID="promo-limite">
            {d.limitLabel}
            {d.remainingTotal != null && d.remainingTotal > 0 ? ` · restam ${d.remainingTotal}` : ''}
            {d.reservedCount > 0 ? ` · ${d.reservedCount} reservad${d.reservedCount === 1 ? 'o' : 'os'}` : ''}
          </Text>
        ) : null}
        {d?.eligibilityLabel ? (
          <View style={styles.planPill} testID="promo-exclusiva">
            <Ionicons name="star" size={12} color="#B45309" />
            <Text style={styles.planText}>{d.eligibilityLabel}</Text>
          </View>
        ) : null}
        {d?.unavailableReason === 'PLAN_REQUIRED' ? (
          <Text style={[styles.until, {color: '#B45309'}]} testID="promo-precisa-plano">
            {d.planWithinDays
              ? `Assine este plano para ganhar (vale por ${d.planWithinDays} dias após a assinatura).`
              : 'Assine este plano para ganhar.'}
          </Text>
        ) : used ? (
          <View style={styles.usedPill} testID="promo-usada">
            <Ionicons name={d.unavailableReason === 'SOLD_OUT' ? 'close-circle' : 'checkmark-circle'} size={13} color="#6B7280" />
            <Text style={styles.usedText}>
              {d.unavailableReason === 'SOLD_OUT'
                ? 'Esgotada'
                : `Você já usou${d.lastUsedAt ? ` em ${new Date(d.lastUsedAt).toLocaleDateString('pt-BR', {timeZone: 'America/Sao_Paulo'})}` : ''}`}
            </Text>
          </View>
        ) : d?.usedByMember > 0 && d?.remainingForMember > 0 ? (
          <Text style={styles.until}>Você ainda pode usar {d.remainingForMember}</Text>
        ) : null}

        {onReserve && d?.myReservation ? (
          <View style={styles.reserved} testID="promo-reservada">
            <Text style={styles.reservedTitle}>Reservado para você até {hhmm(d.myReservation.expiresAt)}</Text>
            <Text style={styles.reservedHint}>Mostre a carteirinha no caixa. Depois desse horário a unidade volta para o estoque.</Text>
            <View style={{flexDirection: 'row', gap: 8, marginTop: 6}}>
              {onUseCard ? (
                <Pressable style={[styles.btn, {backgroundColor: accent}]} onPress={onUseCard} testID="promo-abrir-cartao">
                  <Text style={styles.btnText}>Abrir carteirinha</Text>
                </Pressable>
              ) : null}
              <Pressable style={[styles.btn, styles.btnGhost]} onPress={() => onCancel?.(d)} disabled={busy} testID="promo-cancelar">
                <Text style={[styles.btnText, {color: '#6B7280'}]}>Cancelar reserva</Text>
              </Pressable>
            </View>
          </View>
        ) : onReserve && d?.canReserve ? (
          <Pressable
            style={[styles.btn, {backgroundColor: accent, alignSelf: 'flex-start', marginTop: 8}]}
            onPress={() => onReserve(d)}
            disabled={busy}
            testID="promo-resgatar">
            {busy ? <ActivityIndicator color="#FFFFFF" size="small" /> : <Text style={styles.btnText}>Resgatar</Text>}
          </Pressable>
        ) : onUseCard && d?.available && d?.totalLimit == null ? (
          <Pressable
            style={[styles.btn, styles.btnGhost, {alignSelf: 'flex-start', marginTop: 8, borderColor: accent}]}
            onPress={onUseCard}
            testID="promo-quero-usar">
            <Text style={[styles.btnText, {color: accent}]}>Quero usar</Text>
          </Pressable>
        ) : null}
        {onReserve && d?.canReserve && d?.reservationLabel ? (
          <Text style={styles.until}>Ao resgatar, fica reservado por {d.reservationLabel}.</Text>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    flexDirection: 'row',
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    borderWidth: 1.5,
    marginBottom: 10,
    overflow: 'hidden',
  },
  value: {
    width: 128,
    paddingVertical: 12,
    paddingHorizontal: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  original: {
    ...F.regular, fontSize: 12, color: '#6B7280', textDecorationLine: 'line-through', marginTop: 4},
  headline: {fontSize: 22, ...F.heavy, marginTop: 2, textAlign: 'center'},
  por: {...F.bold, fontSize: 12, marginTop: 2},
  headlineText: {
    ...F.regular, fontSize: 15, lineHeight: 19},
  caption: {
    ...F.regular, fontSize: 11, color: '#6B7280', textAlign: 'center', marginTop: 2},
  savings: {borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2, marginTop: 6},
  savingsText: {color: '#FFFFFF', fontSize: 10, ...F.heavy, },
  info: {flex: 1, padding: 12, justifyContent: 'center'},
  cardUsed: {opacity: 0.6},
  btn: {paddingHorizontal: 14, paddingVertical: 8, borderRadius: 10, alignItems: 'center', justifyContent: 'center', minHeight: 36},
  btnGhost: {backgroundColor: '#FFFFFF', borderWidth: 1.5, borderColor: '#E5E7EB'},
  btnText: {...F.bold, color: '#FFFFFF', fontSize: 13},
  reserved: {marginTop: 8, backgroundColor: '#ECFDF5', borderRadius: 10, padding: 10},
  reservedTitle: {...F.bold, color: '#047857', fontSize: 13},
  reservedHint: {fontSize: 12, color: '#065F46', marginTop: 2},
  planPill: {
    flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-start',
    backgroundColor: '#FEF3C7', borderRadius: 999, paddingHorizontal: 8, paddingVertical: 3, marginTop: 6},
  planText: {...F.bold, fontSize: 11, color: '#B45309'},
  usedPill: {
    flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-start',
    backgroundColor: '#F3F4F6', borderRadius: 999, paddingHorizontal: 8, paddingVertical: 3, marginTop: 6},
  usedText: {...F.bold, fontSize: 11, color: '#6B7280'},
  name: {fontSize: 15, ...F.bold, color: '#1F2937'},
  desc: {
    ...F.regular, fontSize: 13, color: '#4B5563', marginTop: 4},
  until: {
    ...F.regular, fontSize: 12, color: '#9CA3AF', marginTop: 6},
});
