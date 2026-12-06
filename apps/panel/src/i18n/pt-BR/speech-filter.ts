import type { SpeechFilterDictionary } from "../en/speech-filter";

const speechFilter: SpeechFilterDictionary = {
  /** Settings menu entry. */
  menu: "Filtro de fala",
  title: "Filtro de fala",
  lead: "Um modelo de decisão lê o texto do que a pessoa fala na ligação e marca o que pode ser fala de fundo, ou sugere a leitura provável de um termo do vocabulário do agente. Ele só marca e sugere: nunca apaga nem troca o que a pessoa disse. Vem desligado.",
  guide: "Como funciona, o que sai do servidor e como pedir a exclusão: docs/guides/filtro-de-fala.md",
  model: "Modelo de decisão",
  none: "Nenhum (desligado)",
  /** `{who}` is the name of the person who confirmed and `{when}` is the date and time in the panel's locale. */
  confirmedBy: "Envio confirmado por {who} em {when}.",
  /** Confirmation names the provider (design R12, "Custo e consentimento"). `{provider}` is the provider name. */
  confirm: "O texto da ligação vai para a {provider}.",
  confirmRequired: "Marque a confirmação para ligar este modelo.",
  save: "Salvar",
  saved: "Salvo.",
  keyNeeded: "Salve e teste a chave deste modelo antes de ligá-lo.",
  keysTitle: "Chaves dos modelos",
  /** `{model}` is the model name. */
  keyOf: "Chave de {model}",
  keySaved: "Chave salva",
  keyMissing: "Sem chave",
  keyNew: "Cole a chave nova para trocar",
  keySave: "Salvar e testar",
  remove: "Remover a chave",
  removeInUse: "Desligue o filtro antes de remover a chave do modelo em uso.",
  neverTested: "A chave ainda não foi testada.",
  savedNotTested: "Chave salva. O teste ficou para daqui a alguns minutos: o limite de testes foi atingido.",
  /** `{when}` is the test date and `{result}` is a message from `results`. */
  tested: "Testada em {when}: {result}",
  results: {
    accepted: "aceita.",
    rejected: "o fornecedor recusou a chave. Confira se ela foi copiada inteira e se não foi revogada.",
    model_unavailable: "a chave vale, mas a conta não tem acesso ao modelo.",
    no_credit: "a chave vale, mas a conta está sem crédito.",
    region_unavailable: "o fornecedor não atende o país ou a região deste servidor.",
    rate_limited: "o fornecedor pediu para esperar. Tente de novo em alguns minutos.",
    unreachable: "o fornecedor não foi alcançado. Confira se o servidor alcança a internet.",
    provider_error: "o fornecedor respondeu com erro do lado dele. Costuma passar sozinho: tente de novo em alguns minutos.",
    unexpected_response: "o fornecedor respondeu fora do esperado. Tente de novo mais tarde.",
    not_needed: "este modelo não pede chave.",
  },
  /** Notice of where the text goes. Keep claims within what the provider's source supports. */
  noticeTitle: "Para onde vai o texto",
  location: {
    "this-server": "Este modelo roda neste servidor: o texto não sai daqui.",
    undeclared: "A {provider} não declara onde processa o texto.",
    /** `{country}` comes from `countries`. */
    country: "O serviço da {provider} é hospedado {country}.",
  },
  countries: { US: "nos Estados Unidos" } as Record<string, string>,
  /** Provider display name based on the model's `provider`. */
  providers: { typesafe: "TypeSafe", elevenlabs: "ElevenLabs", openai: "OpenAI" } as Record<string, string>,
  /**
   * Retention by model `provider`, with the source page and date read. Use only what the page states:
   * https://typesafe.ai/legal/privacy-policy, *Retention* section ("Last updated Nov 19, 2025", read on
   * 16/11/2026). Check the page again before changing any wording here.
   */
  retention: {
    typesafe: [
      "A TypeSafe guarda os dados pessoais que recebe, como esse texto, pelo tempo que for razoavelmente necessário para prestar o serviço ou para os fins comerciais dela, sem prazo definido na política.",
      "A pedido, ela apaga esses dados ou os guarda de um jeito que não identifique a pessoa, quando eles não forem mais razoavelmente necessários, salvo se a lei a obrigar a guardá-los por mais tempo.",
    ],
  } as Record<string, string[]>,
  retentionUnread: "A política de retenção deste fornecedor não foi lida pelo projeto.",
  /** `{updated}` is the date shown by the page. `{read}` is when the project read it. */
  source: "Fonte: política de privacidade do fornecedor (atualizada em {updated}), lida em {read}.",
  /** Source for processing location if it differs from the retention page. */
  locationSource: "Fonte do lugar: página do fornecedor, lida em {read}.",
};

export default speechFilter;
