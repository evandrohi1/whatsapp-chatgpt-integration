/*
 * Advanced WhatsApp–ChatGPT webhook
 *
 * This script extends the basic WhatsApp webhook to include:
 *  - Conversation memory per user stored in a JSON file
 *  - Integration with the OpenAI ChatGPT API to generate context‑aware replies
 *  - Handling of simple FAQ responses without calling the AI
 *  - Support for function calling: creating files in a tasks directory when
 *    ChatGPT requests it via a defined function
 *
 * Environment variables required:
 *   VERIFY_TOKEN       – token used for webhook verification
 *   WHATSAPP_TOKEN     – WhatsApp permanent access token
 *   PHONE_NUMBER_ID    – WhatsApp Business phone number ID
 *   OPENAI_API_KEY     – your OpenAI API key (for ChatGPT)
 *   PORT               – optional port (default 3000)
 */

const http = require('http');
const { URL } = require('url');
const fs = require('fs');

// Load environment variables
const VERIFY_TOKEN = process.env.VERIFY_TOKEN;
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN;
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const PORT = parseInt(process.env.PORT, 10) || 3000;

// File to persist conversation history
const CONV_FILE = 'conversations.json';

/**
 * Load conversation history from disk. Returns an object keyed by user phone
 * number with value = array of message objects
 */
function loadConversations() {
  try {
    if (fs.existsSync(CONV_FILE)) {
      const data = fs.readFileSync(CONV_FILE, 'utf-8');
      return JSON.parse(data);
    }
  } catch (err) {
    console.error('Failed to load conversations:', err);
  }
  return {};
}

/**
 * Persist conversations to disk
 */
function saveConversations(convs) {
  try {
    fs.writeFileSync(CONV_FILE, JSON.stringify(convs, null, 2));
  } catch (err) {
    console.error('Failed to save conversations:', err);
  }
}

// In-memory conversations cache (loaded on startup)
const conversations = loadConversations();

// Simple FAQ dictionary for quick responses
const FAQ = {
  'horário do check-in': 'O check-in é a partir das 14:00.',
  'horario do checkin': 'O check-in é a partir das 14:00.',
  'horário do check out': 'O check-out deve ser feito até às 12:00.',
  'horario do checkout': 'O check-out deve ser feito até às 12:00.',
  'aceita animais?': 'Aceitamos animais de pequeno porte mediante aviso prévio.'
};

/**
 * Send a WhatsApp message via the Cloud API
 * @param {string} to - recipient ID
 * @param {string} text - message body
 */
async function sendWhatsAppMessage(to, text) {
  if (!WHATSAPP_TOKEN || !PHONE_NUMBER_ID) {
    console.error('Missing WhatsApp credentials; cannot send message');
    return;
  }
  const url = `https://graph.facebook.com/v17.0/${PHONE_NUMBER_ID}/messages`;
  const payload = {
    messaging_product: 'whatsapp',
    to,
    text: { body: text }
  };
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${WHATSAPP_TOKEN}`
    },
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    const errBody = await res.text();
    console.error('Failed to send WhatsApp message:', res.status, errBody);
  }
}

/**
 * Call the OpenAI ChatGPT API with conversation context and optional function
 * definitions. Returns the assistant message (plain text) or a function call
 * request.
 * @param {Array} history - array of chat messages as expected by OpenAI
 */
async function getChatGPTResponse(history) {
  if (!OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY is not defined');
  }
  // Define a function that ChatGPT can call to create files
  const functions = [
    {
      name: 'criarArquivo',
      description: 'Cria um arquivo de texto em uma pasta de tarefas compartilhada',
      parameters: {
        type: 'object',
        properties: {
          nome: { type: 'string', description: 'Nome do arquivo (incluindo .txt)' },
          conteudo: { type: 'string', description: 'Conteúdo do arquivo' }
        },
        required: ['nome', 'conteudo']
      }
    }
  ];
  const body = {
    model: 'gpt-4',
    messages: history,
    functions,
    function_call: 'auto',
    max_tokens: 200,
    temperature: 0.7
  };
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${OPENAI_API_KEY}`
    },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`OpenAI API error ${res.status}: ${errText}`);
  }
  const data = await res.json();
  const message = data.choices[0].message;
  return message;
}

/**
 * Process a user message: update conversation history, handle FAQ, call ChatGPT,
 * handle function calls, and send the appropriate reply back to WhatsApp.
 * @param {string} from - WhatsApp user ID
 * @param {string} msgBody - text of the incoming message
 */
async function processUserMessage(from, msgBody) {
  // Normalize text for FAQ lookup
  const normalized = msgBody.trim().toLowerCase();
  if (FAQ[normalized]) {
    return FAQ[normalized];
  }
  // Load or initialize the conversation history
  let history = conversations[from] || [];
  // If this is the first message, include a system prompt
  if (history.length === 0) {
    history.push({ role: 'system', content: 'Você é um assistente virtual da Santiago Hospedagens. Seja educado, responda em português e ajude os hóspedes.' });
  }
  // Append user message
  history.push({ role: 'user', content: msgBody });
  try {
    const reply = await getChatGPTResponse(history);
    if (reply.function_call) {
      const { name, arguments: args } = reply.function_call;
      if (name === 'criarArquivo') {
        const parsed = JSON.parse(args);
        const tasksDir = 'tarefas';
        if (!fs.existsSync(tasksDir)) {
          fs.mkdirSync(tasksDir);
        }
        const filePath = `${tasksDir}/${parsed.nome}`;
        fs.writeFileSync(filePath, parsed.conteudo);
        const resultMsg = `Arquivo '${parsed.nome}' criado em /${tasksDir}.`;
        history.push({ role: 'assistant', content: resultMsg });
        conversations[from] = history;
        saveConversations(conversations);
        return resultMsg;
      }
    }
    // Normal textual response
    history.push({ role: 'assistant', content: reply.content });
    conversations[from] = history;
    saveConversations(conversations);
    return reply.content;
  } catch (err) {
    console.error('ChatGPT error:', err);
    return 'Desculpe, houve um erro ao processar sua solicitação.';
  }
}

/**
 * HTTP server setup
 */
const server = http.createServer((req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host}`);
  // Verification endpoint
  if (req.method === 'GET' && urlObj.pathname === '/webhook') {
    const mode = urlObj.searchParams.get('hub.mode');
    const token = urlObj.searchParams.get('hub.verify_token');
    const challenge = urlObj.searchParams.get('hub.challenge');
    if (mode && token) {
      if (mode === 'subscribe' && token === VERIFY_TOKEN) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(challenge);
        return;
      }
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }
  // Handle incoming messages
  if (req.method === 'POST' && urlObj.pathname === '/webhook') {
    let body = '';
    req.on('data', chunk => {
      body += chunk.toString();
    });
    req.on('end', async () => {
      try {
        const data = JSON.parse(body);
        if (data.object) {
          const entry = data.entry?.[0];
          const change = entry?.changes?.[0];
          const value = change?.value;
          const messages = value?.messages;
          if (messages && messages.length > 0) {
            const message = messages[0];
            const from = message.from;
            const msgBody = message.text?.body || '';
            const responseText = await processUserMessage(from, msgBody);
            await sendWhatsAppMessage(from, responseText);
          }
        }
        res.writeHead(200);
        res.end('EVENT_RECEIVED');
      } catch (err) {
        console.error('Webhook processing error:', err);
        res.writeHead(500);
        res.end('Internal Server Error');
      }
    });
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, () => {
  console.log(`ChatGPT WhatsApp webhook running at http://localhost:${PORT}/webhook`);
});