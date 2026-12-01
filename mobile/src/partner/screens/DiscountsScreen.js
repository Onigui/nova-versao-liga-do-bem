import React, {useCallback, useState} from 'react';
import {FlatList, Pressable, RefreshControl, Text, View} from 'react-native';
import {useFocusEffect} from '@react-navigation/native';
import Icon from 'react-native-vector-icons/Ionicons';
import {COLORS, formatDateBR, usePartner} from '../PartnerContext';
import {Badge, Button, Card, Empty, styles as ui} from '../ui';
import {describePromo} from '../../utils/promo';

export function discountStatus(d, now = Date.now()) {
  if (!d.isActive) return {text: 'Pausada', tone: 'muted'};
  if (d.validFrom && new Date(d.validFrom).getTime() > now)
    return {text: 'Agendada', tone: 'warn'};
  if (d.validUntil && new Date(d.validUntil).getTime() < now)
    return {text: 'Encerrada', tone: 'muted'};
  // Total disponível entregue: some do app dos associados sozinha
  if (d.totalLimit && (d.uses || 0) >= d.totalLimit)
    return {text: 'Esgotada', tone: 'muted'};
  return {text: 'No ar', tone: 'ok'};
}

export default function DiscountsScreen({navigation}) {
  const {api, isOwner} = usePartner();
  const [items, setItems] = useState(null);
  // Planos da ONG (para "exclusiva para o plano Anual")
  const [plans, setPlans] = useState(null);
  // Associados que apertaram "Resgatar" e estão a caminho
  const [reservations, setReservations] = useState([]);
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await api('GET', '/partner/discounts');
      setItems(r.discounts);
      if (Array.isArray(r.plans) && r.plans.length) setPlans(r.plans);
      api('GET', '/partner/promo-reservations')
        .then(x => setReservations(x?.reservations || []))
        .catch(() => {});
      setError('');
    } catch (e) {
      setError(e.message);
    }
  }, [api]);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  return (
    <FlatList
      style={ui.screen}
      contentContainerStyle={ui.content}
      data={items || []}
      keyExtractor={d => d.id}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={async () => {
            setRefreshing(true);
            await load();
            setRefreshing(false);
          }}
        />
      }
      ListHeaderComponent={
        <View>
          <Text style={[ui.muted, {marginBottom: 12}]}>
            As promoções "no ar" aparecem para os membros no app SóciONG, na
            página da sua empresa.
          </Text>
          <Button
            title="Tabela de preços (comparação)"
            variant="secondary"
            icon={<Icon name="pricetags-outline" size={20} color={COLORS.primary} />}
            onPress={() => navigation.navigate('PriceTable')}
            style={{marginBottom: 10}}
            testID="tabela-precos"
          />
          {isOwner ? (
            <Button
              title="Nova promoção"
              icon={<Icon name="add-circle" size={22} color="#FFFFFF" />}
              onPress={() => navigation.navigate('DiscountForm', {plans})}
              style={{marginBottom: 14}}
              testID="nova-promocao"
            />
          ) : null}
          {error ? (
            <Text style={[ui.error, {marginBottom: 10}]}>{error}</Text>
          ) : null}
          {reservations.length ? (
            <View
              testID="reservas-ativas"
              style={{backgroundColor: COLORS.okSoft, borderRadius: 12, padding: 12, marginBottom: 14}}>
              <Text style={{fontWeight: '800', color: COLORS.ok, marginBottom: 6}}>
                Resgates reservados ({reservations.length}): associados a caminho
              </Text>
              {reservations.slice(0, 20).map(r => (
                <Text key={r.id} style={{color: COLORS.text, fontSize: 13, marginBottom: 2}}>
                  {r.memberName} · {r.promoName} · até{' '}
                  {new Date(r.expiresAt).toLocaleTimeString('pt-BR', {
                    timeZone: 'America/Sao_Paulo',
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </Text>
              ))}
              <Text style={[ui.muted, {fontSize: 12, marginTop: 4}]}>
                A unidade fica separada até o horário. Se a pessoa não vier, volta para o estoque sozinha.
              </Text>
            </View>
          ) : null}
        </View>
      }
      ListEmptyComponent={
        items ? <Empty text="Nenhuma promoção cadastrada ainda." /> : null
      }
      renderItem={({item: d}) => {
        const st = discountStatus(d);
        return (
          <Pressable
            disabled={!isOwner}
            onPress={() => navigation.navigate('DiscountForm', {discount: d, plans})}>
            <Card>
              <View
                style={[
                  ui.row,
                  {justifyContent: 'space-between', marginBottom: 6},
                ]}>
                <Text
                  style={{
                    fontSize: 20,
                    fontWeight: '900',
                    color: COLORS.primary,
                  }}>
                  {d.badge || describePromo(d).badge}
                </Text>
                <Badge text={st.text} tone={st.tone} />
              </View>
              <Text
                style={{fontSize: 16, fontWeight: '700', color: COLORS.text}}>
                {d.name}
              </Text>
              <Text style={[ui.muted, {marginTop: 2, color: COLORS.primaryDark}]}>
                {d.label || describePromo(d).label}
              </Text>
              {d.description ? (
                <Text style={[ui.muted, {marginTop: 2}]}>{d.description}</Text>
              ) : null}
              <Text style={[ui.muted, {marginTop: 8, fontSize: 13}]}>
                {d.validUntil
                  ? `De ${formatDateBR(d.validFrom)} até ${formatDateBR(
                      d.validUntil,
                    )}`
                  : `Desde ${formatDateBR(d.validFrom)} · sem data de fim`}
                {` · usada ${d.uses || 0}x`}
              </Text>
              <Text style={[ui.muted, {marginTop: 2, fontSize: 13}]} testID={`limite-${d.id}`}>
                {d.limitLabel || '1 por associado'}
                {d.totalLimit ? ` · restam ${Math.max(0, d.totalLimit - (d.uses || 0))}` : ''}
              </Text>
            </Card>
          </Pressable>
        );
      }}
    />
  );
}
