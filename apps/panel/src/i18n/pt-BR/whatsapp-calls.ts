import type { WhatsAppCallsDictionary } from "../en/whatsapp-calls";

const whatsappCalls: WhatsAppCallsDictionary = {
  title: "Ligação pelo WhatsApp",
  lead: "Conecte o número da empresa lendo um QR Code, como mais um aparelho do WhatsApp. O agente escolhido atende na hora quem liga pelo WhatsApp para esse número.",
  howItWorks:
    "O agente atende assim que a ligação chega, com o mesmo aviso de gravação e os mesmos limites de custo e de duração das ligações pela operadora, e a ligação conta no mesmo limite de ligações recebidas ao mesmo tempo. Neste canal não há transferência para uma pessoa: quando alguém pede para falar com a equipe, o agente oferece deixar um recado.",
  answeredBy: "Quem atende",
  nobody: "Ninguém: as ligações tocam só no celular",
  noAgent: "Nenhum agente atende este número. As ligações pelo WhatsApp continuam tocando só no celular até você escolher um.",
  unavailable: "O processo de voz deste servidor ainda não tem a chave do serviço de ligação pelo WhatsApp. Isso acontece quando a atualização foi feita por um atualizador antigo. Rode no servidor, uma vez:",
  serviceAbsent: "O serviço de ligação pelo WhatsApp não está instalado neste servidor.",
  serviceCost:
    "O servidor monta e inicia este serviço opcional quando você solicita. A compilação baixa as imagens base e as dependências. O serviço tem um limite de memória de 256 MB.",
  installService: "Instalar o serviço de ligação pelo WhatsApp",
  servicePreparing: "O servidor está montando o serviço de ligação pelo WhatsApp. Isso pode levar alguns minutos.",
  serviceFailed: {
    no_disk: "O servidor precisa de mais espaço livre em disco para montar o serviço de ligação pelo WhatsApp.",
    pull_failed: "O servidor não conseguiu montar o serviço de ligação pelo WhatsApp. Verifique o registro da compilação, a conexão de rede e o espaço em disco.",
    start_failed: "O serviço de ligação pelo WhatsApp foi montado, mas não iniciou. Verifique os registros, a memória disponível e o espaço em disco.",
    remove_failed: "O servidor não conseguiu remover o serviço de ligação pelo WhatsApp.",
    unknown: "O servidor não conseguiu instalar o serviço de ligação pelo WhatsApp.",
  },
  noDisk: "O servidor tem {free} GB livres e precisa de {needed} GB para montar o serviço de ligação pelo WhatsApp. Libere cerca de {missing} GB ou aumente o tamanho do disco.",
  lowMemory: "Quando o serviço foi instalado, o servidor tinha menos memória disponível que o teto dele (256 MB). Ele está de pé, mas pode faltar memória para o resto do Arcanex Voice. Acompanhe o servidor, ou remova o serviço.",
  imageKept: "O serviço foi removido e a memória foi liberada, mas os arquivos dele não saíram do disco, porque outra coisa neste servidor os usa. O servidor tenta de novo sozinho a cada minuto. Para tentar agora, rode no servidor:",
  serviceRetry: "O servidor tenta de novo sozinho em cerca de 10 minutos. O registro do que aconteceu fica no servidor, em deploy/agent/agent.log.",
  serviceRemoving: "Removendo o serviço de ligação pelo WhatsApp do servidor. Leva até um minuto.",
  removeService: "Remover o serviço de ligação pelo WhatsApp",
  removeServiceConfirm:
    "Remover o serviço de ligação pelo WhatsApp deste servidor? Nenhum número fica conectado para ligações, e a memória e o disco dele são liberados. Se um número já foi conectado aqui, confira no celular dele, em Dispositivos conectados, se este aparelho saiu, e remova-o se ainda estiver lá. Para voltar, é só instalar de novo.",
  removeServiceConfirmPhone:
    "Remover o serviço de ligação pelo WhatsApp deste servidor? O número {phone} foi o último conectado aqui: confira no celular dele, em Dispositivos conectados, se este aparelho saiu, e remova-o se ainda estiver lá. A memória e o disco do serviço são liberados. Para voltar, é só instalar de novo.",
  removeServiceYes: "Remover o serviço de ligação pelo WhatsApp",
  agentNever: "O agente deste servidor, que é quem instala e remove o serviço, ainda não falou com o painel. Sem ele, o pedido fica esperando. Para executar agora, rode no servidor:",
  agentSilent: "O agente deste servidor, que é quem instala e remove o serviço, não está respondendo. O pedido fica esperando até ele voltar. Para executar agora, rode no servidor:",
  riskTitle: "Antes de conectar",
  risk: "A ligação pelo WhatsApp usa um cliente não oficial (o WaCalls), que conecta o número como mais um aparelho, e não a API oficial da Meta. O WhatsApp pode restringir ou bloquear o número, sem aviso. Use um número dedicado ao atendimento, nunca o seu pessoal.",
  devices:
    "Quem decide em que aparelhos a ligação toca é o WhatsApp. Com aparelhos conectados demais, ela toca só no celular, e este serviço deixa de recebê-la. Este serviço ocupa um lugar: deixe no máximo dois outros aparelhos conectados ao número e faça uma ligação de teste depois de conectar.",
  messagesNumber:
    "O número {phone} está conectado para mensagens, em WhatsApp. Se você conectar o mesmo número aqui, serão dois aparelhos conectados ao mesmo WhatsApp: se o número for bloqueado, as mensagens e as ligações param juntas.",
  sameNumber:
    "Este número também está conectado para mensagens. São dois aparelhos conectados ao mesmo WhatsApp. Se o número for bloqueado, as mensagens e as ligações param juntas. Com aparelhos conectados demais, as ligações tocam só no celular.",
  connect: "Conectar",
  starting: "Preparando a conexão. O QR Code aparece em alguns segundos.",
  qrTitle: "Leia o código com o celular do número",
  steps: [
    "Abra o WhatsApp no celular do número que vai receber as ligações.",
    "Toque em Mais opções (ou em Configurações) e depois em Dispositivos conectados.",
    "Toque em Conectar dispositivo e aponte a câmera para este código.",
  ],
  qrAlt: "QR Code para conectar o número à ligação pelo WhatsApp",
  qrRenew: "O código é trocado sozinho algumas vezes e vale por poucos minutos. Esta tela acompanha e avisa quando conectar.",
  qrBetween: "Gerando o próximo código.",
  connected: "Conectado",
  connectedNumber: "Número conectado: {phone}",
  connectedUnknown: "Um número está conectado.",
  since: "Conectado desde {when}.",
  disconnect: "Desconectar",
  disconnectConfirm: "Desconectar {phone} da ligação pelo WhatsApp? O aparelho sai de Dispositivos conectados no celular, e para voltar será preciso ler o QR Code outra vez.",
  disconnectYes: "Desconectar {phone}",
  thisNumber: "o número conectado",
  failed: {
    logged_out:
      "O número desconectou: o aparelho foi removido em Dispositivos conectados, no celular, ou o WhatsApp encerrou a conexão. O WhatsApp desconecta os aparelhos vinculados quando o celular principal fica mais de 14 dias sem uso.",
    qr_expired: "O QR Code não foi lido a tempo, e a tentativa foi encerrada.",
    pairing_failed: "O WhatsApp encerrou a tentativa antes de mostrar o QR Code. Tente de novo. Se acontecer outra vez, atualize o Arcanex Voice.",
    missing:
      "O serviço de ligação pelo WhatsApp não tem mais esta conexão. Isso acontece quando ele reinicia com uma tentativa que não chegou a parear, e também depois de restaurar um backup, de mudar de servidor ou de reinstalar o serviço, porque o pareamento não entra no backup.",
  },
  reconnect: "Conectar de novo",
  newCode: "Gerar novo código",
};

export default whatsappCalls;
