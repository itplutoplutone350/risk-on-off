import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();
const port = process.env.PORT || 3000;

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

const ai = new GoogleGenAI();

// --- Dati di mercato veri (Yahoo Finance, endpoint pubblico) ---
// Senza questi dati Gemini risponde dalla conoscenza generale e le
// indicazioni escono sempre uguali: qui recuperiamo prezzi e variazioni
// reali al momento dell'analisi e li passiamo nel prompt.
const INDEX_SYMBOLS = [
    ['ES=F', 'Futures S&P 500'], ['NQ=F', 'Futures Nasdaq 100'], ['^GDAXI', 'DAX'],
    ['FTSEMIB.MI', 'FTSE MIB'], ['^STOXX50E', 'Euro Stoxx 50'], ['^VIX', 'VIX'],
    ['CL=F', 'Petrolio WTI'], ['BZ=F', 'Petrolio Brent'], ['GC=F', 'Oro'],
    ['EURUSD=X', 'EUR/USD'], ['^TNX', 'Treasury USA 10 anni (rendimento %)'],
];

// Lista titoli di partenza: la pagina puo' modificarla (aggiungi/togli) e la
// invia con la richiesta di analisi; questa resta il default.
const DEFAULT_TITOLI = [
    ['A2A.MI', 'A2A'], ['AVIO.MI', 'Avio'], ['IF.MI', 'Banca Ifis'],
    ['BNP.PA', 'BNP Paribas'], ['ACA.PA', 'Credit Agricole'], ['EDNR.MI', 'Edison risp.'],
    ['ENEL.MI', 'Enel'], ['ENI.MI', 'Eni'], ['HER.MI', 'Hera'], ['IG.MI', 'Italgas'],
    ['PST.MI', 'Poste Italiane'], ['SRG.MI', 'Snam'], ['STMPA.PA', 'STMicroelectronics'],
    ['TEN.MI', 'Tenaris'], ['TRN.MI', 'Terna'], ['TPRO.MI', 'Technoprobe'],
    ['INGA.AS', 'ING Group'],
    ['SYLD.MI', 'Global X Euro Stoxx 50 Covered Call (SYLD)'],
    ['MLPD', 'Invesco US Energy Infrastructure MLP (MLPD)'],
    ['IQQ6.DE', 'iShares Developed Markets Property Yield (IQQ6)'],
    ['JEPE.MI', 'JPM Europe Equity Premium Income (JEPE)'],
    ['JEPG.MI', 'JPM Global Equity Premium Income (JEPG)'],
    ['JEPI', 'JPM US Equity Premium Income (JEPI)'],
    ['VGWD.DE', 'Vanguard FTSE All-World High Dividend Yield (VGWD)'],
    ['BTP10.MI', 'Future BTP 10 anni'],
    ['DBXG.DE', 'Xtrackers Eurozone Government Bond 25+ (riferimento sovrane eurozona lunghe, inclusa Austria)'],
];

const YAHOO_HEADERS = { 'User-Agent': 'Mozilla/5.0' };

// Quote con contesto per giudicare se il prezzo e' basso o alto:
// variazione giornaliera, variazione a 1 mese e posizione nel range
// delle ultime 52 settimane (0% = sui minimi, 100% = sui massimi).
async function fetchQuote(symbol) {
    try {
        const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1y&interval=1d`;
        const r = await fetch(url, { headers: YAHOO_HEADERS });
        if (!r.ok) return null;
        const j = await r.json();
        const result = j?.chart?.result?.[0];
        const meta = result?.meta;
        if (!meta || typeof meta.regularMarketPrice !== 'number') return null;
        const price = meta.regularMarketPrice;
        const closes = (result?.indicators?.quote?.[0]?.close || []).filter(c => typeof c === 'number');
        const prev = closes.length >= 2 ? closes[closes.length - 2] : (meta.chartPreviousClose ?? meta.previousClose);
        const change = prev ? ((price - prev) / prev) * 100 : null;
        const monthAgo = closes.length > 21 ? closes[closes.length - 22] : null;
        const changeMonth = monthAgo ? ((price - monthAgo) / monthAgo) * 100 : null;
        const hi = meta.fiftyTwoWeekHigh, lo = meta.fiftyTwoWeekLow;
        const rangePos = (typeof hi === 'number' && typeof lo === 'number' && hi > lo)
            ? ((price - lo) / (hi - lo)) * 100 : null;
        return { price, change, changeMonth, rangePos };
    } catch {
        return null;
    }
}

async function fetchQuotes(symbols) {
    const results = await Promise.all(symbols.map(async ([symbol, name]) => {
        const q = await fetchQuote(symbol);
        return q ? { symbol, name, ...q } : null;
    }));
    return results.filter(Boolean);
}

function fmtPct(v) {
    return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
}

function formatQuotes(quotes) {
    return quotes.map(q => {
        let line = `- ${q.name} (${q.symbol}): ${q.price.toFixed(2)}`;
        if (q.change !== null) line += `, oggi ${fmtPct(q.change)}`;
        if (q.changeMonth !== null) line += `, ultimo mese ${fmtPct(q.changeMonth)}`;
        if (q.rangePos !== null) line += `, posizione nel range 52 settimane ${q.rangePos.toFixed(0)}% (0=minimi, 100=massimi)`;
        return line;
    }).join('\n');
}

// Cerca un titolo per nome indicativo su Yahoo Finance e restituisce
// il miglior candidato quotato (azioni/ETF), con simbolo e nome.
app.get('/api/search', async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q) return res.status(400).json({ success: false, error: 'Nome mancante' });
    try {
        const url = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=8&newsCount=0`;
        const r = await fetch(url, { headers: YAHOO_HEADERS });
        if (!r.ok) throw new Error('Ricerca non riuscita');
        const j = await r.json();
        const quotes = (j?.quotes || []).filter(x =>
            x.symbol && ['EQUITY', 'ETF', 'MUTUALFUND', 'INDEX'].includes(x.quoteType));
        if (!quotes.length) {
            return res.json({ success: false, error: `Nessun titolo trovato per "${q}". Prova con il nome esatto o il ticker.` });
        }
        // Preferisci quotazioni europee (.MI, .PA, .DE, .AS...) a parita' di rilevanza.
        const european = quotes.find(x => /\.(MI|PA|DE|AS|SW|L|MC|BR|VI|LS)$/.test(x.symbol));
        const best = european || quotes[0];
        res.json({
            success: true,
            data: {
                symbol: best.symbol,
                name: best.shortname || best.longname || best.symbol,
                exchange: best.exchDisp || '',
                alternatives: quotes.slice(0, 5).map(x => ({
                    symbol: x.symbol,
                    name: x.shortname || x.longname || x.symbol,
                    exchange: x.exchDisp || ''
                }))
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/', (req, res) => {
    res.render('index', { defaultTitoli: JSON.stringify(DEFAULT_TITOLI) });
});

app.post('/api/analyze', async (req, res) => {
    try {
        const now = new Date().toLocaleString('it-IT', { timeZone: 'Europe/Rome', dateStyle: 'full', timeStyle: 'short' });

        // Lista titoli dalla pagina (modificabile dall'utente); default se assente.
        let titoli = DEFAULT_TITOLI;
        if (Array.isArray(req.body?.titoli) && req.body.titoli.length) {
            titoli = req.body.titoli
                .filter(t => t && typeof t.symbol === 'string' && t.symbol.trim())
                .slice(0, 60)
                .map(t => [t.symbol.trim().toUpperCase(), String(t.name || t.symbol).trim()]);
        }

        const [indexQuotes, titoliQuotes] = await Promise.all([
            fetchQuotes(INDEX_SYMBOLS),
            fetchQuotes(titoli)
        ]);
        const indexData = indexQuotes.length ? formatQuotes(indexQuotes) : '(dati indici non disponibili)';
        const titoliData = titoliQuotes.length ? formatQuotes(titoliQuotes) : '(dati titoli non disponibili)';
        const missing = titoli.filter(([s]) => !titoliQuotes.some(q => q.symbol === s)).map(([, n]) => n);

        const firstPrompt = `
Oggi è ${now} (ora italiana).
Questi sono i dati di mercato reali e aggiornati in questo momento:
${indexData}

Basandoti SOLO su questi dati (non inventare prezzi, notizie o eventi che non compaiono qui), analizza il clima di mercato: futures USA, DAX, FTSE MIB, Euro Stoxx, VIX, petrolio, oro, EUR/USD e rendimento Treasury 10 anni.
Assegna un indice numerico complessivo di Risk-On / Risk-Off da 1 a 90 con decimale a 1 cifra (dove 1 è estremo Risk-On ed euforia, e 90 è estremo Risk-Off con panico/paura). Lo score deve riflettere le variazioni reali qui sopra: indici in rialzo e VIX basso = score basso; indici in calo e VIX alto = score alto.
Fornisci una breve motivazione in italiano di massimo 5 frasi che citi le variazioni concrete dei dati forniti e una previsione per domani.
        `.trim();

        const response1 = await ai.models.generateContent({
            model: 'gemini-3.5-flash-lite',
            contents: [{ role: 'user', parts: [{ text: firstPrompt }] }],
            config: {
                responseMimeType: 'application/json',
                responseSchema: {
                    type: "OBJECT",
                    properties: {
                        score: { type: "NUMBER", description: "Indice Risk-On / Risk-Off da 1 a 90." },
                        motivation: { type: "STRING", description: "Breve motivazione in italiano." }
                    },
                    required: ["score", "motivation"]
                }
            }
        });

        const macroData = JSON.parse(response1.text);

        const secondPrompt = `
Oggi è ${now} (ora italiana).
Contesto di rischio appena calcolato: Score Risk ${macroData.score}/90 - Sintesi: "${macroData.motivation}".
Questi sono i prezzi reali e aggiornati dei titoli da valutare, con variazione di oggi, variazione dell'ultimo mese e posizione nel range delle ultime 52 settimane (0% = sui minimi annuali, 100% = sui massimi annuali):
${titoliData}
${missing.length ? `Per questi titoli il prezzo non è disponibile nei dati: ${missing.join(', ')}. Per loro indica Hold e dillo nella motivazione.` : ''}

OTTICA DELL'INVESTITORE (fondamentale, applicala rigorosamente): è un investitore contrarian sul prezzo, NON insegue il momentum.
- "Buy" SOLO quando il prezzo è basso e conveniente rispetto alla sua storia recente (posizione nel range 52 settimane bassa, indicativamente sotto il 35%, oppure calo mensile marcato) E non ci sono segnali evidenti di ulteriori crolli (niente caduta libera in corso: variazione di oggi non fortemente negativa, contesto di rischio non estremo).
- "Sell" quando il prezzo è alto (posizione nel range indicativamente sopra il 75%), specie se è salito molto di recente (forte rialzo nell'ultimo mese), perché è plausibile una correzione.
- "Hold" per i titoli neutri: prezzo a metà range, movimenti contenuti, oppure prezzo basso ma con rischio evidente di ulteriori ribassi (in quel caso non è ancora il momento di comprare: Hold, non Buy).
NON dare Buy solo perché oggi il titolo sale, e NON dare Sell solo perché oggi scende: la variazione di oggi da sola non decide. Decide il livello del prezzo rispetto al range annuale e al movimento dell'ultimo mese, con il contesto di rischio come freno.

Valuta TUTTI i titoli elencati sopra${missing.length ? ' più quelli senza prezzo' : ''}, uno per uno, con indicazione "Buy", "Hold" o "Sell" e breve motivazione che citi i numeri reali: prezzo, posizione nel range 52 settimane e variazione mensile.

Restituisci un array JSON puro con tutti i titoli valutati. Per ciascun elemento includi:
- "name": Nome del titolo o ETF
- "ticker": Simbolo Yahoo tra parentesi nei dati
- "action": Esattamente una tra "Buy", "Hold", "Sell"
- "reason": Breve motivazione (massimo 2 frasi) con i numeri reali
        `.trim();

        const response2 = await ai.models.generateContent({
            model: 'gemini-3.5-flash-lite',
            contents: [{ role: 'user', parts: [{ text: secondPrompt }] }],
            config: {
                responseMimeType: 'application/json',
                responseSchema: {
                    type: "ARRAY",
                    items: {
                        type: "OBJECT",
                        properties: {
                            name: { type: "STRING" },
                            ticker: { type: "STRING" },
                            action: { type: "STRING", description: "Deve essere Buy, Hold o Sell" },
                            reason: { type: "STRING" }
                        },
                        required: ["name", "ticker", "action", "reason"]
                    }
                }
            }
        });

        let titoliResult = JSON.parse(response2.text);
        const orderPriority = { "BUY": 1, "SELL": 2, "HOLD": 3 };
        titoliResult.sort((a, b) => {
            const pA = orderPriority[(a.action || "").trim().toUpperCase()] || 4;
            const pB = orderPriority[(b.action || "").trim().toUpperCase()] || 4;
            return pA - pB;
        });

        res.json({
            success: true,
            data: {
                score: macroData.score,
                motivation: macroData.motivation,
                titoli: titoliResult
            }
        });
    } catch (error) {
        console.error("Errore durante la doppia analisi:", error);
        let errorMsg = error.message;
        if (errorMsg.includes('429') || errorMsg.includes('Too Many Requests')) {
            errorMsg = "Troppe richieste inviate a Gemini in pochi secondi. Attendi un momento e riprova.";
        }
        res.status(500).json({ success: false, error: errorMsg });
    }
});

if (process.env.NODE_ENV !== 'production') {
    app.listen(port, () => {
        console.log(`Server avviato sulla porta ${port}`);
    });
}

export default app;
