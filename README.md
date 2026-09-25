# transip-mcp

MCP-server voor het beheer van DNS-records en het bestellen van domeinen bij [TransIP](https://www.transip.nl) via de TransIP REST API v6.

Achtergrond en API-details: [docs/onderzoek.md](docs/onderzoek.md).

## Tools

| Tool | Doel | Schrijft |
|---|---|---|
| `list_domains` | domeinen in het account (zonder auth code) | nee |
| `list_dns_records` | records van een domein, optioneel filter op `name` en `type` | nee |
| `get_nameservers` | nameservers van een domein | nee |
| `get_dnssec` | DNSSEC-entries van een domein | nee |
| `add_dns_record` | één record toevoegen | ja |
| `update_dns_record` | content en/of TTL van één record wijzigen | ja |
| `delete_dns_record` | één record verwijderen | ja |
| `replace_dns_zone` | alle records vervangen (vereist `confirm: true`, geeft de oude zone terug) | ja |
| `check_domain_availability` | beschikbaarheid van 1 tot 20 domeinnamen | nee |
| `get_domain_price` | beschikbaarheid, prijs en regels van de extensie voor registreren of verhuizen | nee |
| `register_domain` | nieuw domein registreren (**kost geld**, alleen met `TRANSIP_ALLOW_ORDERS=true`) | ja |
| `transfer_domain` | domein naar TransIP verhuizen met verhuiscode (**kost geld**, alleen met `TRANSIP_ALLOW_ORDERS=true`) | ja |

Ondersteunde types: `A`, `AAAA`, `CNAME`, `MX`, `NS`, `TXT`, `SRV`, `SSHFP`, `TLSA`, `CAA`, `NAPTR`, `ALIAS`.

Gedrag:

- Record-namen zijn relatief. `@`, `""` en `example.com.` worden `@`. `www.example.com.` wordt `www`.
- De server controleert de content vóór het verzoek (IP-adressen, MX- en SRV-formaat, TTL tussen 60 en 2592000).
- Records hebben bij TransIP geen ID. Als meerdere records dezelfde naam en hetzelfde type hebben, moet je bij `update_dns_record` `current_content` meegeven, en bij `delete_dns_record` `content`.
- `update_dns_record` gebruikt `PATCH` als alleen de content verandert. Verandert de TTL, of zijn er meerdere records met dezelfde naam, type en TTL, dan verwijdert de server het oude record en voegt het nieuwe toe. Als toevoegen mislukt, zet de server het oude record terug.

### Domeinen bestellen

- `register_domain` en `transfer_domain` zijn alleen zichtbaar met `TRANSIP_ALLOW_ORDERS=true`, en niet in read-only mode.
- De eerste aanroep zonder `confirm` bestelt niets. Die geeft de beschikbaarheid en de prijs terug. Pas een tweede aanroep met `confirm: true` bestelt.
- Prijzen komen zoals TransIP ze teruggeeft (eurocenten, excl. btw). Controleer de definitieve prijs op de TransIP-site.
- Je kunt direct nameservers en DNS-records meegeven. De server controleert de records vóór de bestelling.
- `TRANSIP_ALLOWED_DOMAINS` geldt ook voor bestellingen. Staat een domein niet in de lijst, dan bestelt de server het niet.
- `TRANSIP_TEST_MODE=true` werkt ook hier: TransIP controleert de bestelling maar voert hem niet uit.
- De verhuiscode komt niet terug in de uitvoer van een tool.
- Opzeggen van domeinen zit er bewust niet in.

## Installatie

```sh
npm install
npm run build
```

Node.js 20 of hoger is nodig.

## Configuratie

Maak in het TransIP control panel (Account > API) een key pair of een access token.

| Variabele | Beschrijving |
|---|---|
| `TRANSIP_LOGIN` | TransIP-klantnaam (bij key pair) |
| `TRANSIP_PRIVATE_KEY` | private key als PEM-tekst |
| `TRANSIP_PRIVATE_KEY_FILE` | pad naar de private key (alternatief voor `TRANSIP_PRIVATE_KEY`) |
| `TRANSIP_ACCESS_TOKEN` | vast access token (alternatief voor key pair) |
| `TRANSIP_DEMO` | `true`: gebruik het publieke TransIP demo-account (zet testmodus aan) |
| `TRANSIP_READ_ONLY` | `true`: alleen leestools, en een read-only token |
| `TRANSIP_TEST_MODE` | `true`: TransIP controleert schrijfacties maar voert ze niet uit (`?test=1`) |
| `TRANSIP_ALLOWED_DOMAINS` | komma-gescheiden lijst van domeinen die de server mag gebruiken |
| `TRANSIP_ALLOW_ORDERS` | `true`: zet `register_domain` en `transfer_domain` aan (kost geld) |
| `TRANSIP_WHITELIST_ONLY` | `true`: token werkt alleen vanaf IP-adressen op de TransIP-whitelist |
| `TRANSIP_TOKEN_EXPIRATION` | geldigheid van tokens bij key pair, standaard `30 minutes` |

Met een key pair maakt de server zelf kortlevende tokens en vernieuwt die automatisch. Dit is de aanbevolen optie.

### Claude Code

```sh
claude mcp add transip \
  -e TRANSIP_LOGIN=jouwklantnaam \
  -e TRANSIP_PRIVATE_KEY_FILE=/pad/naar/transip.key \
  -e TRANSIP_ALLOWED_DOMAINS=example.com \
  -- node /pad/naar/transip-mcp/dist/index.js
```

### Claude Desktop

In `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "transip": {
      "command": "node",
      "args": ["/pad/naar/transip-mcp/dist/index.js"],
      "env": {
        "TRANSIP_LOGIN": "jouwklantnaam",
        "TRANSIP_PRIVATE_KEY_FILE": "/pad/naar/transip.key",
        "TRANSIP_ALLOWED_DOMAINS": "example.com"
      }
    }
  }
}
```

### Eerst veilig proberen

Begin met `TRANSIP_DEMO=true` (demo-account), of met je eigen account en `TRANSIP_TEST_MODE=true` of `TRANSIP_READ_ONLY=true`.

## Ontwikkeling

```sh
npm test          # unit- en MCP-tests met een gesimuleerde TransIP API
npm run typecheck
npm run build
```

## Veiligheid

- De private key staat alleen in het geheugen. De server logt de key niet en geeft hem nooit terug in tool-uitvoer.
- `list_domains` geeft de auth code (verhuiscode) van domeinen niet terug.
- Gebruik `TRANSIP_ALLOWED_DOMAINS` en `TRANSIP_READ_ONLY` om de schade te beperken als het model een fout maakt.
