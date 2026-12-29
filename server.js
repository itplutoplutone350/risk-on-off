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
const SYMBOLS = [
    // Indici e futures
    ['ES=F', 'Futures S&P 500'], ['NQ=F', 'Futures Nasdaq 100'], ['^GDAXI', 'DAX'],
    ['FTSEMIB.MI', 'FTSE MIB'], ['^STOXX50E', 'Euro Stoxx 50'], ['^VIX', 'VIX'],
    ['CL=F', 'Petrolio WTI'], ['BZ=F', 'Petrolio Brent'], ['GC=F', 'Oro'],
    ['EURUSD=X', 'EUR/USD'], ['^TNX', 'Treasury USA 10 anni (rendimento %)'],
    // Titoli
    ['A2A.MI', 'A2A'], ['AVIO.MI', 'Avio'], ['IF.MI', 'Banca Ifis'],
    ['BNP.PA', 'BNP Paribas'], ['ACA.PA', 'Credit Agricole'], ['EDNR.MI', 'Edison risp.'],
    ['ENEL.MI', 'Enel'], ['ENI.MI', 'Eni'], ['HER.MI', 'Hera'], ['IG.MI', 'Italgas'],
    ['PST.MI', 'Poste Italiane'], ['SRG.MI', 'Snam'], ['STMPA.PA', 'STMicroelectronics'],
    ['TEN.MI', 'Tenaris'], ['TRN.MI', 'Terna'], ['TPRO.MI', 'Technoprobe'],
    ['INGA.AS', 'ING Group'],
    // ETF
    ['SYLD.MI', 'Global X Euro Stoxx 50 Covered Call (SYLD)'],
    ['MLPD', 'Invesco US Energy Infrastructure MLP (MLPD)'],
    ['IQQ6.DE', 'iShares Developed Markets Property Yield (IQQ6)'],
    ['JEPE.MI', 'JPM Europe Equity Premium Income (JEPE)'],
    ['JEPG.MI', 'JPM Global Equity Premium Income (JEPG)'],
    ['JEPI', 'JPM US Equity Premium Income (JEPI)'],
    ['VGWD.DE', 'Vanguard FTSE All-World High Dividend Yield (VGWD)'],
    // Obbligazionario: future BTP 10 anni e ETF governativi eurozona lunghi
    // come riferimento per BTP medio-lungo e sovrane austriache lunghe
    ['BTP10.MI', 'Future BTP 10 anni'],
    ['DBXG.DE', 'Xtrackers Eurozone Government Bond 25+ (riferimento sovrane eurozona lunghe, inclusa Austria)'],
];

async function fetchQuote(symbol) {
    try {
        const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=5m`;
        const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        if (!r.ok) return null;
        const j = await r.json();
        const meta = j?.chart?.result?.[0]?.meta;
        if (!meta || typeof meta.regularMarketPrice !== 'number') return null;
        const price = meta.regularMarketPrice;
        const prev = meta.chartPreviousClose ?? meta.previousClose;
        const change = prev ? ((price - prev) / prev) * 100 : null;
        return { price, change };
    } catch {
        return null;
    }
}

async function fetchMarketData() {
    const results = await Promise.all(SYMBOLS.map(async ([symbol, name]) => {
        const q = await fetchQuote(symbol);
        return q ? { symbol, name, ...q } : null;
    }));
    return results.filter(Boolean);
}

function formatQuotes(quotes) {
    return quotes.map(q =>
        `- ${q.name} (${q.symbol}): ${q.price.toFixed(2)}${q.change !== null ? `, variazione ${q.change >= 0 ? '+' : ''}${q.change.toFixed(2)}% rispetto alla chiusura precedente` : ''}`
    ).join('\n');
}

app.get('/', (req, res) => {
    res.render('index');
});

app.get('/api/analyze', async (req, res) => {
    try {
        const now = new Date().toLocaleString('it-IT', { timeZone: 'Europe/Rome', dateStyle: 'full', timeStyle: 'short' });
        const quotes = await fetchMarketData();
        const marketData = quotes.length
            ? formatQuotes(quotes)
            : '(dati di mercato non disponibili in questo momento)';

        const firstPrompt = `
Oggi è ${now} (ora italiana).
Questi sono i dati di mercato reali e aggiornati in questo momento:
${marketData}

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
Questi sono i prezzi reali e aggiornati in questo momento:
${marketData}

Valuta ciascuno dei seguenti asset e titoli specifici fornendo un'indicazione sintetica tra "Buy", "Hold" o "Sell" e una breve motivazione tecnica legata alla variazione e al livello di prezzo reali qui sopra e al contesto di rischio. Se per un titolo il prezzo non compare nei dati, dillo nella motivazione e basati sul contesto di settore.
- Azioni e Utility: A2A (A2A), Avio (AVIO), Banca Ifis (IF), BNP Paribas (BNP), Credit Agricole (ACA), Edison risp. (EDNR), Enel (ENEL), Eni (ENI), Hera (HER), Italgas (IG), Poste Italiane (PST), Snam (SRG), STMicroelectronics (SGM), Tenaris (TW10), Terna (TRN), technoprobe, ing group.
- ETF tematici e di reddito: Global X Euro Stoxx 50 Covered Call (SYLD), Invesco US Energy Infrastructure MLP (MLPD), iShares Developed Markets Property Yield (IQQ6), JPM Europe Equity Premium Income (JEPE), JPM Global Equity Premium Income (JEPG), JPM US Equity Premium Income (JEPI), Vanguard FTSE All-World High Dividend Yield (VGWD).
- Obbligazionario: BTP a medio-lungo termine e obbligazioni sovrane austriache a lungo termine.

Restituisci un array JSON puro contenente la lista di tutti i titoli analizzati. Per ciascun elemento includi:
- "name": Nome del titolo o ETF
- "ticker": Ticker identificativo
- "action": Esattamente una tra "Buy", "Hold", "Sell"
- "reason": Breve motivazione (massimo 2 frasi) che citi prezzo o variazione reali quando disponibili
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

        let titoliData = JSON.parse(response2.text);
        const orderPriority = { "SELL": 1, "BUY": 2, "HOLD": 3 };
        titoliData.sort((a, b) => {
            const pA = orderPriority[(a.action || "").trim().toUpperCase()] || 4;
            const pB = orderPriority[(b.action || "").trim().toUpperCase()] || 4;
            return pA - pB;
        });

        res.json({
            success: true,
            data: {
                score: macroData.score,
                motivation: macroData.motivation,
                titoli: titoliData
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
