# Onderzoek: MCP-server voor TransIP DNS

Doel: een MCP-server die met de TransIP REST API (v6) ten minste DNS-records kan lezen en instellen.

## 1. Bestaande oplossingen

- Er is geen officiële of bekende community MCP-server voor TransIP gevonden.
- Wel bestaan er clients die als referentie dienen:
  - [transip/transip-api-php](https://github.com/transip/transip-api-php) (officieel, volledig)
  - [transip/tipctl](https://github.com/transip/tipctl) (officiële CLI)
  - [python-transip](https://pypi.org/project/python-transip/), [transip crate (Rust)](https://docs.rs/transip/latest/transip/)
  - [acme.sh dns_transip.sh](https://github.com/acmesh-official/acme.sh/blob/master/dnsapi/dns_transip.sh) (minimale DNS-implementatie)
- Andere DNS-providers hebben al een MCP-server (bijvoorbeeld easyDNS). Het concept is dus bewezen.

Conclusie: zelf bouwen. De API is klein en goed gedocumenteerd.

## 2. TransIP REST API v6

Base URL: `https://api.transip.nl/v6`

### 2.1 Authenticatie

Twee opties:

1. **Handmatig token** (control panel > Account > API). Eenvoudig, maar het token verloopt en moet dan opnieuw worden gemaakt.
2. **Key pair (aanbevolen)**. Maak in het control panel een key pair. De server vraagt zelf een kortlevend JWT aan:

```
POST /v6/auth
Signature: <base64(RSA-SHA512(body, privateKey))>
Content-Type: application/json

{
  "login": "<klantnaam>",
  "nonce": "<random hex, 32 tekens>",
  "read_only": false,
  "expiration_time": "30 minutes",
  "label": "transip-mcp-<timestamp>",
  "global_key": true
}
```

- Antwoord: `{"token": "<JWT>"}`. Gebruik daarna `Authorization: Bearer <JWT>`.
- De signature wordt berekend over exact dezelfde JSON-bytes die worden verstuurd.
- `global_key: false` betekent: het token werkt alleen vanaf IP-adressen op de whitelist.
- `read_only: true` geeft een token dat niets kan wijzigen. Nuttig als veiligheidsmodus.
- Label moet uniek zijn. Het verlooptijdstip staat in de JWT-claim `exp`. Vernieuw het token ongeveer 60 seconden voor `exp`.
- Bron: `src/Repository/AuthRepository.php` in de officiële PHP-client.

### 2.2 Testmodus

- Demo-token: de officiële PHP-client bevat een publiek demo-token (`TRANSIP_API_DEMO_TOKEN`) voor een demo-account.
- Query-parameter `?test=1`: de API valideert de request maar voert niets uit. Goed voor een "dry run".

### 2.3 Rate limit

Response-headers: `X-Rate-Limit-Limit`, `X-Rate-Limit-Remaining`, `X-Rate-Limit-Reset`. De server moet bij HTTP 429 wachten tot `Reset`.

### 2.4 DNS-endpoints

Alle paden onder `/v6/domains/{domainName}`.

| Actie | Methode | Pad | Body |
|---|---|---|---|
| Records lezen | GET | `/dns` | geen |
| Record toevoegen | POST | `/dns` | `{"dnsEntry": {...}}` |
| Record wijzigen (content) | PATCH | `/dns` | `{"dnsEntry": {...}}` |
| Hele zone vervangen | PUT | `/dns` | `{"dnsEntries": [...]}` |
| Record verwijderen | DELETE | `/dns` | `{"dnsEntry": {...}}` |
| DNSSEC lezen / vervangen | GET / PUT | `/dnssec` | `{"dnsSecEntries": [{keyTag, flags, algorithm, publicKey}]}` |
| Nameservers lezen / vervangen | GET / PUT | `/nameservers` | `{"nameservers": [{hostname, ipv4, ipv6}]}` |

Andere nuttige endpoints: `GET /v6/domains` (lijst domeinen), `GET /v6/domains/{name}`, `GET /v6/api-test` (ping).

`dnsEntry`-object:

```json
{ "name": "www", "expire": 300, "type": "A", "content": "203.0.113.10" }
```

- `name`: relatief aan het domein. `@` is de apex.
- `expire`: TTL in seconden.
- `type`: `A`, `AAAA`, `CNAME`, `MX`, `NS`, `TXT`, `SRV`, `SSHFP`, `TLSA`, `CAA`, `NAPTR`, `ALIAS`.
- `content`: bij MX de prioriteit mee in content (`"10 mail.example.com."`), bij SRV `"prio weight port target"`.

### 2.5 Aandachtspunten

- **Records hebben geen ID.** Een record wordt geïdentificeerd door de combinatie `name + type + expire (+ content)`. DELETE heeft de exacte waarden nodig.
- **PATCH** wijzigt alleen `content`, en faalt als er meerdere records met dezelfde `name + type` zijn. Veilige aanpak voor "update": DELETE oude + POST nieuwe, of eerst lezen en valideren.
- **PUT vervangt de hele zone.** Een fout hierin wist alle records. Alleen aanbieden met expliciete bevestiging en een backup (vorige zone teruggeven in het resultaat).
- DNS werkt alleen als het domein de TransIP-nameservers gebruikt.
- Wijzigingen zijn niet direct zichtbaar: TTL en propagatie.

## 3. Voorstel ontwerp MCP-server

### 3.1 Techniek

- **TypeScript + `@modelcontextprotocol/sdk`**, transport **stdio** (lokaal in Claude Desktop / Claude Code). Later optioneel Streamable HTTP.
- Node `crypto.sign('sha512', body, privateKey)` levert de signature. Geen extra dependencies nodig.
- Alternatief: Python met `mcp` (FastMCP) + `cryptography`. Even geschikt; keuze is een voorkeur.

### 3.2 Configuratie (environment variables)

| Variabele | Doel |
|---|---|
| `TRANSIP_LOGIN` | klantnaam |
| `TRANSIP_PRIVATE_KEY` of `TRANSIP_PRIVATE_KEY_FILE` | private key (PEM) |
| `TRANSIP_ACCESS_TOKEN` | alternatief: vast token |
| `TRANSIP_READ_ONLY` | `true` = alleen lezen (token met `read_only`) |
| `TRANSIP_TEST_MODE` | `true` = alle schrijfacties met `?test=1` |
| `TRANSIP_ALLOWED_DOMAINS` | optionele allowlist van domeinen |

### 3.3 Tools

Minimaal (DNS):

| Tool | Beschrijving | Schrijft |
|---|---|---|
| `list_domains` | domeinen in het account | nee |
| `list_dns_records` | records van een domein, optioneel filter op name/type | nee |
| `add_dns_record` | één record toevoegen | ja |
| `update_dns_record` | content/TTL van één uniek record wijzigen | ja |
| `delete_dns_record` | één exact record verwijderen | ja |
| `replace_dns_zone` | hele zone vervangen, vereist `confirm: true`, geeft oude zone terug | ja, destructief |

Uitbreiding (later): `get_nameservers` / `set_nameservers`, `get_dnssec` / `set_dnssec`, `get_domain`, en eventueel VPS, SSL, enz.

Domeinen bestellen (toegevoegd):

| Actie | Methode | Pad | Body |
|---|---|---|---|
| Beschikbaarheid | GET | `/v6/domain-availability/{name}` | geen |
| TLD-info en prijs | GET | `/v6/tlds/{tld}` (bijvoorbeeld `.nl`) | geen |
| Registreren | POST | `/v6/domains` | `domainName`, optioneel `contacts`, `nameservers`, `dnsEntries` |
| Verhuizen | POST | `/v6/domains` | idem, plus `authCode` |

Beschikbaarheid-status: `free`, `notfree`, `inyouraccount`, `unavailable`, `internalpull`, `internalpush`, met een lijst `actions` (bijvoorbeeld `register`, `transfer`).

- Gebruik MCP tool annotations: `readOnlyHint` voor leestools, `destructiveHint` voor delete en replace.
- Valideer input vóór het API-verzoek (type, IP-formaat, TTL, trailing dot bij CNAME/MX).
- Geef na elke schrijfactie de nieuwe staat van de betrokken records terug.

### 3.4 Veiligheid

- Private key nooit loggen of teruggeven in tool-output.
- Standaard kortlevende tokens (30 minuten), in geheugen, automatisch vernieuwen.
- `TRANSIP_READ_ONLY` en `TRANSIP_ALLOWED_DOMAINS` beperken schade bij fouten van het model.
- Bij voorkeur IP-whitelist in TransIP gebruiken (`global_key: false`) als de server op een vaste machine draait.

### 3.5 Testen

- Unit tests met gemockte `fetch` (signature, token-refresh, request-bodies).
- Integratietest tegen het demo-token en `?test=1`.

## 4. Volgende stappen

1. Keuze: TypeScript (gebouwd, zie README).
2. Project opzetten (package, lint, tests).
3. API-client met auth + DNS-endpoints.
4. MCP-tools uit 3.3.
5. README met configuratie voor Claude Desktop / Claude Code.
