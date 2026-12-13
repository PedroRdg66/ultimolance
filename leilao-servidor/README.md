# Leilão da Liga — servidor próprio

Esta pasta serve o jogo e faz o modo **Jogar online** funcionar sem a Claude:
os teus amigos abrem o endereço do servidor, um cria a sala, os outros entram com o código.

## Arrancar

1. Instala o [Node.js](https://nodejs.org) (versão 18 ou superior).
2. **Windows:** duplo clique em `iniciar.bat`  ·  **Mac/Linux:** `./iniciar.sh`
   (ou, num terminal, dentro da pasta: `npm install` e `node server.js`).
3. O terminal mostra os endereços, por exemplo:
   ```
   Neste computador:   http://localhost:3000/
   Na tua rede (wifi): http://192.168.1.20:3000/
   ```
4. Quem estiver no mesmo wifi abre o endereço "Na tua rede".

## Jogar com amigos fora de casa

O servidor tem de estar acessível pela internet. Três caminhos:

- **Túnel (o mais fácil, sem mexer no router):** com o servidor a correr, usa o
  [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) ou o
  [ngrok](https://ngrok.com): `ngrok http 3000`. Partilha o endereço `https://…` que aparecer.
- **Router:** abre a porta 3000 (TCP) para o teu computador e partilha o teu IP público.
- **Alojar num servidor/VPS** (Render, Railway, Fly.io, etc.): basta correr `node server.js`.
  Usa `HTTPS`; os WebSockets funcionam sem configuração extra (o jogo liga-se a `/ws`).

## Editar jogadores

O botão **⚙ Jogadores** (lista de jogadores, clubes, notas e posições) aparece:

- em quem abre o jogo **no próprio computador do servidor** (`http://localhost:3000`);
- ou noutro dispositivo, se definires uma palavra-passe e abrires `http://…/?admin=PALAVRA-PASSE`:
  - Windows (cmd): `set ADMIN_KEY=segredo && node server.js`
  - Mac/Linux: `ADMIN_KEY=segredo node server.js`

As alterações ficam guardadas em `data/` e ficam iguais para toda a gente.
Para voltar à lista original, apaga `data/game__players.json`.

> Atrás de um proxy (nginx, túnel, etc.) o "computador do servidor" deixa de ser reconhecido
> por segurança — nesse caso usa `ADMIN_KEY`.

## Opções (variáveis de ambiente)

| Variável    | Para quê                                           | Por omissão |
|-------------|----------------------------------------------------|-------------|
| `PORT`      | Porta do servidor                                  | `3000`      |
| `HOST`      | Interface (`127.0.0.1` = só este computador)       | `0.0.0.0`   |
| `ADMIN_KEY` | Palavra-passe para editar jogadores à distância    | (nenhuma)   |
| `DATA_DIR`  | Onde guardar os dados                              | `./data`    |
| `GRACE_MS`  | Tempo que um jogador desligado mantém o lugar      | `6000`      |

## O que há na pasta

```
server.js            servidor (HTTP + WebSocket)
public/index.html    o jogo (o teu ficheiro, sem alterações)
public/liga-shim.js  cliente que liga o jogo a este servidor
data/                lista de jogadores editada
```

Para atualizar o jogo, substitui `public/index.html` pela nova versão — o servidor
volta a ligá-lo automaticamente, sem reiniciar.

## Guardar os jogadores para sempre (Render)

No Render (plano gratuito) o disco é apagado a cada deploy. Para as alterações feitas em **⚙ Jogadores**
ficarem para sempre, o servidor pode guardar a lista no próprio repositório do GitHub:

1. GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate.
   Escolhe só este repositório e dá a permissão **Contents: Read and write**. Copia o token.
2. No Render, em **Environment**, junta:
   - `GITHUB_TOKEN` = o token
   - `GITHUB_REPO` = `o-teu-utilizador/nome-do-repositorio`
   - (opcional) `GITHUB_BRANCH` = ramo, se não for o principal
3. Cada vez que carregares em guardar, o ficheiro `data/game__players.json` é atualizado no GitHub
   (sem reiniciar o site). Nos deploys seguintes o servidor volta a usar essa lista.

## Fase de escalação

Depois do leilão e antes do campeonato há um ecrã de escalação: cada treinador escolhe a
**formação** e o **estilo de jogo** (Equilibrado, Atacar, Defender, Pressão total) e carrega em
**Pronto**. Mexer na equipa cancela a confirmação. O anfitrião carrega em "Começar campeonato" quando
todos estão prontos, ou o campeonato arranca sozinho quando acaba a contagem (45 s com 5 em campo,
90 s com 11). Os bots estão sempre prontos.

## Notas

- Como funciona o online: o anfitrião é quem corre o leilão; os outros enviam lances.
  Se um jogador sair (ou perder a ligação mais de uns segundos), um bot ocupa o lugar.
  Se o anfitrião sair, a sala fecha.
- Para testar sozinho, abre dois separadores no mesmo browser: cada separador conta como um jogador.
- Há limite de 12 pessoas por sala.
