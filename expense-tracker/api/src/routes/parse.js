import { Router } from 'express';
import Anthropic from '@anthropic-ai/sdk';
import { db } from '../db/init.js';
import { localDate } from '../localDate.js';
import { parseTextValidators, parseImageValidators, sanitizeBase64Image } from '../middleware/validators.js';

const router = Router();

// Claude API service (uses the Max subscription): text parsing, and images when the API key fails
const CLAUDE_API_URL = process.env.CLAUDE_API_URL || 'http://claude-api:3100';
const CLAUDE_API_SECRET = process.env.CLAUDE_API_SECRET;

const JSON_ONLY_SYSTEM_PROMPT = 'Respond with ONLY a single raw JSON object matching the schema in the user message. No prose before or after. No markdown fences. No commentary.';

async function askClaude(prompt, image) {
  const res = await fetch(`${CLAUDE_API_URL}/api/prompt`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${CLAUDE_API_SECRET}`,
    },
    // Low effort: pulling amount/vendor/date out of a short line is extraction, not reasoning.
    // A picture can hold several orders, so it gets a bit more.
    body: JSON.stringify({ prompt, image, maxTurns: 1, effort: image ? 'medium' : 'low', systemPrompt: JSON_ONLY_SYSTEM_PROMPT }),
    // claude-api gives a picture 60 s per login, and there are two.
    signal: image && AbortSignal.timeout(130_000),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Claude API returned ${res.status}`);
  }
  const data = await res.json();
  if (data.result?.result) return data.result.result;
  if (typeof data.result === 'string') return data.result;
  throw new Error('Unexpected response format from Claude API');
}

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

// The API key first; when it fails (monthly limit reached, no credit, outage, no usable answer) the
// subscription reads the picture. That costs no tokens, so its usage is 0, as for text.
async function askAboutImage(prompt, image) {
  try {
    const response = await anthropic.messages.create({
      model: 'claude-sonnet-5',
      max_tokens: 2000,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', ...image } },
          { type: 'text', text: prompt },
        ],
      }],
    }, { timeout: 30_000, maxRetries: 0 }); // no retry: the subscription is the second try
    const textBlock = response.content.find((block) => block.type === 'text');
    if (!textBlock) throw new Error('Claude response contained no text block');
    return {
      parsed: JSON.parse(extractJsonObject(textBlock.text)),
      usage: { input_tokens: response.usage.input_tokens, output_tokens: response.usage.output_tokens },
    };
  } catch (error) {
    console.warn('Image via API key failed, trying the subscription:', error.message);
    try {
      const text = await askClaude(prompt, image);
      return { parsed: JSON.parse(extractJsonObject(text)), usage: { input_tokens: 0, output_tokens: 0 } };
    } catch (fallbackError) {
      const reason = error.error?.error?.message || error.message;
      throw new Error(`Could not read the image. API key: ${reason}\nSubscription: ${fallbackError.message}`);
    }
  }
}

// Extract the first balanced JSON object from a response. Tolerates prose
// preamble/suffix and markdown code fences — the model occasionally ignores
// "return only JSON" and wraps the object in commentary.
function extractJsonObject(text) {
  if (typeof text !== 'string') throw new Error(`expected string response, got ${typeof text}`);
  const start = text.indexOf('{');
  if (start === -1) throw new Error(`no JSON object in response: ${text.slice(0, 120)}`);

  let depth = 0;
  let inString = false;
  let escape = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (escape) { escape = false; continue; }
    if (inString) {
      if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced JSON in response: ${text.slice(start, start + 120)}`);
}

// Parse expense or income from text
router.post('/text', parseTextValidators, async (req, res) => {
  try {
    const { text } = req.body;

    if (!text) {
      return res.status(400).json({ error: 'Text is required' });
    }

    const expenseCategories = db.prepare("SELECT id, name FROM categories WHERE type = 'expense'").all();
    const incomeCategories = db.prepare("SELECT id, name FROM categories WHERE type = 'income'").all();

    const expenseCategoryList = expenseCategories.map(c => `${c.id}: ${c.name}`).join('\n');
    const incomeCategoryList = incomeCategories.map(c => `${c.id}: ${c.name}`).join('\n');

    const content = await askClaude(`Analyze this text and determine if it's an EXPENSE (money spent) or INCOME (money received).

Text: "${text}"

INCOME indicators: received, got paid, salary, gaji, terima, dapat, income, freelance, transfer masuk, refund, cashback, bonus, commission, dividend
EXPENSE indicators: bought, paid, spent, beli, bayar, lunch, dinner, grab, gojek, shopping, bill, groceries

EXPENSE categories:
${expenseCategoryList}

INCOME categories:
${incomeCategoryList}

Return ONLY valid JSON:
{
  "type": "expense" or "income",
  "amount": <number>,
  "description": "<string>",
  "vendor": "<string or null>",
  "category_id": <number from appropriate category list above>,
  "date": "<YYYY-MM-DD, use today if not specified: ${localDate()}>",
  "confidence": <0-1 how confident you are>
}

If you cannot extract transaction info, return: {"error": "reason"}`);

    const parsed = JSON.parse(extractJsonObject(content));
    res.json(parsed);
  } catch (error) {
    console.error('Parse text error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Parse expense or income from image (receipt/transfer proof)
router.post('/image', sanitizeBase64Image, parseImageValidators, async (req, res) => {
  try {
    const { image } = req.body; // base64 encoded image

    if (!image) {
      return res.status(400).json({ error: 'Image is required (base64)' });
    }

    const expenseCategories = db.prepare("SELECT id, name FROM categories WHERE type = 'expense'").all();
    const incomeCategories = db.prepare("SELECT id, name FROM categories WHERE type = 'income'").all();

    const expenseCategoryList = expenseCategories.map(c => `${c.id}: ${c.name}`).join('\n');
    const incomeCategoryList = incomeCategories.map(c => `${c.id}: ${c.name}`).join('\n');

    // Detect media type from base64 header or default to jpeg
    let mediaType = 'image/jpeg';
    if (image.startsWith('/9j/')) mediaType = 'image/jpeg';
    else if (image.startsWith('iVBOR')) mediaType = 'image/png';
    else if (image.startsWith('R0lGOD')) mediaType = 'image/gif';
    else if (image.startsWith('UklGR')) mediaType = 'image/webp';

    const prompt = `First classify this image, then extract data.

Set "kind" to:
- "expense" if it is a receipt, invoice, bill, purchase, or payment/transfer proof (money spent or received). This includes e-commerce/delivery app screenshots (Shopee, Tokopedia, Lazada, GoFood, GrabFood, etc.) of an order list, order detail or checkout that show what was paid
- "food" if it is a photo of food or a meal/drink to estimate nutrition for
- "unknown" if it is neither (e.g. person, scenery, a screenshot with no amount paid)

EXPENSE categories:
${expenseCategoryList}

INCOME categories:
${incomeCategoryList}

If kind is "expense", return ONLY this JSON:
{
  "kind": "expense",
  "type": "expense" or "income",
  "amount": <number - total amount>,
  "description": "<brief description>",
  "vendor": "<store/sender name>",
  "category_id": <number from the appropriate category list above>,
  "date": "<YYYY-MM-DD from image, or today: ${localDate()}>",
  "items": ["<item1>", "<item2>"],
  "confidence": <0-1>
}

For an app order screenshot, "amount" is the order total actually paid (e.g. "Total pesanan" / "Total N produk"), not the item's list or strikethrough price, "vendor" is the shop name, and "description" is the product.
If the image shows SEVERAL separate orders or receipts, return ONLY {"kind": "expense", "transactions": [<one object per order, each with the expense fields above except "kind">]}.

Dates on Indonesian receipts are day first: "28.12.26" is 2026-12-28, "05/01/27" is 2027-01-05.

If kind is "food", estimate nutrition and return ONLY this JSON:
{
  "kind": "food",
  "description": "<short description of the meal, e.g. 'Nasi goreng + telur + es teh'>",
  "calories": <integer total kcal estimate>,
  "protein_g": <number grams>,
  "carbs_g": <number grams>,
  "fat_g": <number grams>,
  "items": [{"name": "<food>", "calories": <integer>, "portion": "<e.g. 1 plate>"}],
  "date": "${localDate()}",
  "confidence": <0-1>
}

If kind is "unknown", return ONLY: {"kind": "unknown", "reason": "<short reason>"}`;

    const { parsed, usage } = await askAboutImage(prompt, { media_type: mediaType, data: image });

    // Backward compat: older prompt versions / receipts without an explicit
    // discriminator are treated as expenses.
    if (!parsed.kind && !parsed.error) parsed.kind = 'expense';

    // Add token usage for cost tracking
    parsed.usage = usage;

    res.json(parsed);
  } catch (error) {
    console.error('Parse image error:', error);
    res.status(500).json({ error: error.message });
  }
});

export default router;
