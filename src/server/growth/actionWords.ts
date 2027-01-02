export const ACTION_KEY = /^_*(action|act|do|op|operation|cmd|command|method|task|func|function)s?_*$/i;
export const SEARCH_KEY = /^(q|query|search)$/i;

export const CHANGING_VERBS = (
  'add delete remove destroy erase wipe purge cancel terminate buy pay redeem submit subscribe unsubscribe follow unfollow ' +
  'unlike enable disable activate deactivate reset revoke approve reject accept decline confirm suspend ban unban unblock ' +
  'restart reboot shutdown disconnect dismiss logout withdraw unpublish'
).split(' ');

const LOGIN_ENDS = 'log-out log-off sign-out sign-off';
const ALWAYS_ACTIONS = `${LOGIN_ENDS} un-subscribe up-vote down-vote add-to-cart delete remove`;
const SITE_ACTIONS = 'vote flag hide fave submit reply';
const HARMLESS_TO_OPEN = 'log-in sign-in sign-up register cart basket check-out';

const PAGE_ACTIONS = [
  'purchase like place-order order-now buy-now reorder reserve renew end-session log-me-out add-to-bag',
  'abmelden abmeldung ausloggen kaufen bestellen nachbestellen buchen bezahlen löschen entfernen stornieren kündigen',
  'reservieren sitzung-beenden abo-beenden vertrag-beenden',
  'sofort-kaufen jetzt-kaufen in-den-warenkorb-legen in-den-einkaufswagen-legen in-den-korb-legen bestellung-aufgeben',
  'passer-commande passer-la-commande passer-ma-commande mettre-au-panier mettre-dans-le-panier',
  'finalizar-pedido realizar-pedido hacer-pedido fazer-pedido bestelling-plaatsen darme-de-baja cerrar-mi-sesión',
  'widerrufen abbestellen abonnieren hinzufügen in-den-warenkorb in-den-einkaufswagen in-den-korb bestätigen absenden',
  'abschicken abstimmen aktivieren deaktivieren zurücksetzen ablehnen akzeptieren absagen',
  'déconnexion desconexión déconnecter se-déconnecter acheter payer réserver supprimer effacer retirer annuler résilier ajouter',
  'valider confirmer envoyer s-abonner désabonner se-désabonner désinscrire désinscription activer désactiver',
  'accepter refuser approuver réinitialiser fermer-session fermer-la-session se-désinscrire désabonnement',
  'cerrar-sesión desconectar desconectarse salir comprar pagar reservar eliminar borrar quitar cancelar anular añadir',
  'cerrar-la-sesión agregar suscribirse darse-de-baja dar-de-baja confirmar enviar votar activar',
  'desactivar aceptar rechazar restablecer finalizar-sesión',
  'esci disconnetti scollegati acquista compra paga prenota elimina cancella rimuovi annulla disdici aggiungi',
  'conferma invia vota disiscriviti attiva disattiva accetta rifiuta',
  'sair terminar-sessão encerrar-sessão excluir apagar remover adicionar assinar ativar desativar',
  'aceitar recusar',
  'uitloggen afmelden kopen betalen verwijderen annuleren opzeggen toevoegen bevestigen versturen uitschrijven',
  'reserveren in-winkelwagen in-winkelmand',
].join(' ');
const PAGES_HARMLESS_TO_OPEN = [
  'anmelden einloggen registrieren warenkorb einkaufswagen kasse connexion se-connecter s-inscrire panier',
  'iniciar-sesión acceder registrarse carrito cesta accedi registrati carrello entrar iniciar-sessão carrinho',
  'inloggen aanmelden winkelwagen winkelmand finalizar-compra',
].join(' ');

const CART = 'cart basket warenkorb einkaufswagen panier carrito cesta carrello carrinho winkelwagen winkelmand';
const CART_VERBS = [
  'clear empty update change increase decrease leeren ändern aktualisieren vider modifier actualiser mettre-à-jour',
  'vaciar cambiar modificar actualizar svuota modifica aggiorna esvaziar limpar alterar atualizar',
  'legen leegmaken wijzigen bijwerken',
].join(' ');
const ACCOUNT = 'account konto compte cuenta conta conto';
const ACCOUNT_VERBS = 'close schließen auflösen fermer clôturer cerrar chiudi encerrar fechar sluiten';

const THINGS = [
  CART,
  ACCOUNT,
  'user profile member customer friend post comment message thread story stories order item line product',
  'wishlist favorite booking subscription membership coupon session password email newsletter address addresses card photo',
  'picture image avatar file plan trial shopping quantity qty',
  'benutzer beitrag kommentar bestellung artikel produkt buchung reservierung termin',
  'abo abonnement mitgliedschaft vertrag verträge tarif passwort',
  'utilisateur commande article produit réservation commentaire contrat',
  'usuario pedido artículo producto bolsa reserva suscripción comentario contrato',
  'ordine articolo prodotto prenotazione abbonamento contratto produto sacola assinatura plano',
  'bestelling reservering',
  'profil perfil adresse dirección nachricht foto bild anzeige mensaje anuncio mensagem annonce messaggio bericht',
].join(' ');
const SMALL_WORDS =
  'do confirm perform wp sso up down now again all my your this it a free to from the jetzt erneut hier alle ' +
  'zahlungspflichtig kostenpflichtig mein meine me zum zur vom mon ma mes le la les l au du de maintenant mi el al del ahora il dal ' +
  'ora ao meu minha agora nu aan mijn';

const SPELLINGS: Record<string, string> = {
  '-': '[-_ ]?',
  ä: '(?:ä|ae|a)',
  ö: '(?:ö|oe|o)',
  ü: '(?:ü|ue|u)',
  á: '[áa]',
  ã: '[ãa]',
  é: '[ée]',
  í: '[íi]',
  ó: '[óo]',
  ñ: '[ñn]',
  à: '[àa]',
  ô: '[ôo]',
  ß: '(?:ß|ss)',
};

function spell(words: string): string {
  const unique = [...new Set(words.split(' '))];
  return unique.map((word) => word.replace(/[^a-z]/g, (letter) => SPELLINGS[letter])).join('|');
}

const THING = `(?:${spell(THINGS)})s?`;
const SMALL = `(?:${spell(SMALL_WORDS)}|\\d+)`;
const BEFORE = `(?:${THING}[-_ ]?|${SMALL}[-_ ])*`;
const AFTER = `(?:[-_ ]?${THING}|[-_ ]${SMALL})*`;

function phraseOf(words: string, start = ''): RegExp {
  return new RegExp(`^${start}${BEFORE}(?:${words})${AFTER}$`, 'i');
}

export interface ActionMatcher {
  whole: RegExp;
  phrase: RegExp;
  start: RegExp;
  opening: RegExp;
}

function matcherOf(words: string, openings: string): ActionMatcher {
  const action = `(?:${spell(`${words} ${openings}`)})`;
  return {
    whole: new RegExp(`^${action}$`, 'i'),
    phrase: phraseOf(action),
    start: new RegExp(`^${action}([-_].*)?$`, 'i'),
    opening: new RegExp(`^(?:${spell(openings)})([-_.].*)?$`, 'i'),
  };
}

const CHANGING_WORDS = `${CHANGING_VERBS.join(' ')} ${SITE_ACTIONS} ${PAGE_ACTIONS}`;
export const CHANGES = matcherOf(CHANGING_WORDS, ALWAYS_ACTIONS);
export const ACTIONS = matcherOf(
  `${CHANGING_WORDS} ${PAGES_HARMLESS_TO_OPEN}`,
  `${ALWAYS_ACTIONS} ${SITE_ACTIONS} ${HARMLESS_TO_OPEN}`,
);
export const BARE_ACTION = ACTIONS.whole;
export const ENDS_LOGIN = new RegExp(`^(?:${spell(LOGIN_ENDS)})$`, 'i');
export const NOUN_PHRASE = /^(purchase[-_]?orders?|follow[-_]?ups?)$/i;
const VERBS_BEFORE_ITEM = [
  SITE_ACTIONS,
  'cancel destroy erase buy pay purchase withdraw confirm approve reject terminate revoke disable deactivate',
  'supprimer effacer annuler acheter payer retirer eliminar borrar cancelar comprar pagar quitar annulla rimuovi',
].join(' ');
const VERBS_AFTER_ITEM = [
  'stornieren löschen entfernen kündigen buchen bezahlen bestellen kaufen',
  'annuleren verwijderen opzeggen boeken betalen kopen',
].join(' ');
export const ACTION_ON_ITEM = new RegExp(
  `^(?:${spell(VERBS_BEFORE_ITEM)})[-_.]|[-_](?:${spell(VERBS_AFTER_ITEM)})$`,
  'i',
);
const VERBS_BY_ID = 'close reopen publish refund schließen fermer clôturer cerrar';
export const VERB_BY_ID = new RegExp(`^(?:${spell(VERBS_BY_ID)})$`, 'i');
export const VERB_AFTER_ID = new RegExp(
  `^(?:${spell(`${VERBS_BY_ID} archive complete block restore trash deny void stop leave`)})$`,
  'i',
);
export const ACTION_NOUN = new RegExp(
  `^(?:${spell('storno stornierung annulation cancellation cancelación anulación cancelamento annullamento annulering')})$`,
  'i',
);
export const PAGE_TITLE =
  /^(remove[-_]before[-_][a-z]|flag[-_]of[-_][a-z]|hide[-_]and[-_]seek|vote[-_]20\d\d[-_][a-z]|(cart|basket|check[-_]?out)[-_]info)/i;

function pairOf(things: string, verbs: string) {
  const thing = spell(things);
  const verb = spell(verbs);
  return { thing: phraseOf(`(?:${thing})s?`), verb: phraseOf(verb), both: phraseOf(verb, `(?=.*(?:${thing}))`) };
}

export const VERBS_ON_THINGS = [pairOf(CART, CART_VERBS), pairOf(ACCOUNT, ACCOUNT_VERBS)];

export const PLAIN_PARAM_WORDS = 'set start stop run like mark'.split(' ');
export const NOUNS = [
  ...PLAIN_PARAM_WORDS,
  ...(
    'import archive transfer upload purchase refund trigger invite block lock release charge patch merge deposit ' +
    'reserve close move claim complete trash'
  ).split(' '),
];
export const READ_WORDS = 'get list find search read fetch show count view describe'.split(' ');
export const WRITE_WORDS = new Set([
  ...NOUNS,
  ...CHANGING_VERBS,
  ...(
    'create update edit save insert modify replace rename clear drop empty truncate flush restore undo rollback send ' +
    'publish execute toggle increment assign unassign unlock kill shut rotate generate regenerate ' +
    'deploy uninstall pause resume reopen install grant deny migrate expire invalidate void write overwrite apply put'
  ).split(' '),
]);
export const JOINED_VERB = /^(delete|remove|reset|create|update|clear|empty|send)(.+)$|(delete|remove|reset|create|update|clear|empty|send)$/;
export const WORD_ENDING =
  /^(s|rs?|ers?|ed|ing|ly|ances?|d(at|by|on|after|before|since)?|(date|time|timestamp)s?)$/;
export const NOT_JOINED = /^((thermo)?nuclear|unclear|preset)$/;

export function wordsOf(text: string): string[] {
  const words = text
    .replace(/auto[-_ ]?complete/gi, 'autocomplete')
    .split(/(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)
    .join(' ');
  return words.toLowerCase().match(/[a-z]+/g) ?? [];
}

export function isWriteWord(word: string): boolean {
  if (WRITE_WORDS.has(word)) return true;
  const joined = JOINED_VERB.exec(word);
  return joined !== null && !NOT_JOINED.test(word) && !WORD_ENDING.test(joined[2] ?? '');
}

export function hasWriteWord(text: string): boolean {
  const words = wordsOf(text);
  const readAt = words.includes('and') ? -1 : words.findIndex((word) => READ_WORDS.includes(word));
  const isNoun = (word: string, at: number) => NOUNS.includes(word) && readAt >= 0 && readAt < at;
  return words.some((word, at) => isWriteWord(word) && !isNoun(word, at));
}

