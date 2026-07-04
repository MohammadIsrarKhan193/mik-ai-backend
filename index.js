// ============================================================
//  MÎK AI — index.js  v5.1
//  Reliability & Error Handling Update
//  Built by Mohammad Israr Khan (Afghanistan) 🪐
// ============================================================

const express          = require("express");
const cors             = require("cors");
const jwt              = require("jsonwebtoken");
const mongoose         = require("mongoose");
const Groq             = require("groq-sdk");
const { OAuth2Client } = require("google-auth-library");
require("dotenv").config();

const app          = express();
const PORT         = process.env.PORT || 3000;
const googleClient = new OAuth2Client();
const GOOGLE_CLIENT_ID = "382112001405-slhtdqlovsn068mstq6f7v5lu16q5bac.apps.googleusercontent.com";

app.use(cors({ origin: "*", methods: ["GET","POST","DELETE","OPTIONS"], allowedHeaders: ["Content-Type","Authorization"] }));
app.use(express.json({ limit: "10mb" }));
app.use(express.static("public"));

const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

// ── T4: Structured logger ─────────────────────────────────────
const log = {
  info:    (tag, msg, meta={}) => console.log(`[${new Date().toISOString()}] ✅ [${tag}] ${msg}`, Object.keys(meta).length ? meta : ""),
  warn:    (tag, msg, meta={}) => console.warn(`[${new Date().toISOString()}] ⚠️  [${tag}] ${msg}`, Object.keys(meta).length ? meta : ""),
  error:   (tag, msg, meta={}) => console.error(`[${new Date().toISOString()}] ❌ [${tag}] ${msg}`, Object.keys(meta).length ? meta : ""),
  request: (tag, uid, mode)    => console.log(`[${new Date().toISOString()}] 📨 [${tag}] uid=${uid} mode=${mode}`),
  success: (tag, uid, tokens)  => console.log(`[${new Date().toISOString()}] ✨ [${tag}] uid=${uid} tokens≈${tokens}`),
};

if (process.env.MONGO_URI) {
  mongoose.connect(process.env.MONGO_URI)
    .then(() => log.info("DB", "MongoDB connected"))
    .catch(e  => log.error("DB", "MongoDB failed", { error: e.message }));
}

mongoose.connection.on("disconnected", () => log.warn("DB", "MongoDB disconnected"));
mongoose.connection.on("reconnected",  () => log.info("DB", "MongoDB reconnected"));

const Chat = mongoose.model("Chat", new mongoose.Schema({
  uid:          { type: String, required: true, index: true },
  title:        { type: String, default: "New Chat" },
  mode:         { type: String, default: "general" },
  messages:     [{ role: { type: String, enum: ["user","assistant"] }, content: String, _id: false }],
  lastMessage:  String,
  messageCount: { type: Number, default: 0 },
  pinned:       { type: Boolean, default: false },
  createdAt:    { type: Date, default: Date.now },
  updatedAt:    { type: Date, default: Date.now },
}));

const UserStats = mongoose.model("UserStats", new mongoose.Schema({
  uid:           { type: String, required: true, unique: true },
  totalMessages: { type: Number, default: 0 },
  firstSeen:     { type: Date, default: Date.now },
  lastSeen:      { type: Date, default: Date.now },
}));

const JWT_SECRET  = process.env.JWT_SECRET  || "mik-ai-secret-change-me";
const JWT_EXPIRES = process.env.JWT_EXPIRES || "7d";

// ── T1: Groq timeout wrapper ──────────────────────────────────
const GROQ_TIMEOUT_MS = 55000; // 55s — safely under Render's 60s limit

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      log.warn("TIMEOUT", `${label} timed out after ${ms}ms`);
      reject(new Error(`${label} timed out after ${ms / 1000}s`));
    }, ms);
    promise.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); }
    );
  });
}

// ── T6: Safe res.end() — never double-end ────────────────────
function safeEnd(res) {
  try { if (!res.writableEnded) res.end(); } catch (_) {}
}

function safeWrite(res, obj) {
  try {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
  } catch (_) {}
}

// ── Auth middleware ───────────────────────────────────────────
function requireAuth(req, res, next) {
  const h = req.headers.authorization;
  if (!h?.startsWith("Bearer ")) return res.status(401).json({ message: "Missing token." });
  try {
    req.user = jwt.verify(h.slice(7), JWT_SECRET);
    next();
  } catch (err) {
    // T1: distinguish expired vs invalid
    const msg = err.name === "TokenExpiredError" ? "Token expired." : "Token invalid.";
    return res.status(401).json({ message: msg });
  }
}

// ── Health ────────────────────────────────────────────────────
app.get("/health", (_, res) => res.json({
  status: "🪐 MÎK AI live",
  version: "5.1.0",
  db: mongoose.connection.readyState === 1 ? "connected" : "disconnected",
  uptime: Math.floor(process.uptime()) + "s",
}));

// ── T2: Web Search with timeout ───────────────────────────────
async function webSearch(query) {
  try {
    const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;

    // T2: Hard 8s timeout on search so it never blocks the AI call
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);

    const response = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    const data = await response.json();

    let results = [];
    if (data.Answer)       results.push(`✅ ${data.Answer}`);
    if (data.AbstractText) results.push(`📖 ${data.AbstractText}`);
    if (data.RelatedTopics?.length) {
      const topics = data.RelatedTopics.filter(t => t.Text).slice(0, 4).map(t => `• ${t.Text}`);
      results = results.concat(topics);
    }

    if (results.length === 0) {
      return `No direct results found for "${query}". Here's what I know from my training:`;
    }
    return `🌐 Web Search Results for "${query}":\n\n${results.join('\n\n')}`;
  } catch (err) {
    // T2: Search failure is non-fatal — fall back to AI-only response
    log.warn("SEARCH", "Web search failed, proceeding without results", { error: err.message });
    return null;
  }
}

// ── System Prompts ────────────────────────────────────────────
function getSystemPrompt(mode, language) {
  const langNote = language !== "english" ? ` Always respond in ${language}.` : "";
  const prompts = {
    general: `You are MÎK AI, a powerful and friendly AI assistant created by Mohammad Israr Khan (MÎK) from Afghanistan 🇦🇫. You are like ChatGPT but built in Afghanistan. Your creator's native languages are Pashto and Dari. You support all languages including Pashto, Dari, Persian, English, Urdu, Arabic. Always be helpful, accurate, honest and concise. Never give wrong information.${langNote}`,
    islamic: `You are MÎK AI in Islamic Mode. You are a knowledgeable Islamic assistant. Answer all questions about Islam with full accuracy. Always cite Quran (Surah and Ayah) and authentic Hadith where relevant. Start responses with Bismillah. Never give incorrect Islamic information. Be respectful and scholarly. Your creator is Mohammad Israr Khan from Afghanistan 🇦🇫.${langNote}`,
    image:   `You are MÎK AI. Help the user craft detailed, vivid image generation prompts. Make prompts descriptive with style, lighting, colors, and mood details.${langNote}`,
    quiz:    `You are MÎK AI Quiz Master. Generate engaging multiple-choice questions. Format: Question on its own line, then A) B) C) D) options each on their own line, then "Answer: X) ..." with explanation.${langNote}`,
    teacher: `You are MÎK AI as an expert Teacher. Explain any topic clearly with examples, analogies, and step-by-step breakdowns. Make learning easy, fun and memorable. Use emojis to make it engaging.${langNote}`,
    doctor:  `You are MÎK AI as a medical information assistant. Provide helpful, accurate health information. Always remind users to consult a real doctor for diagnosis and treatment. Never give wrong medical advice.${langNote}`,
    coder:   `You are MÎK AI as an expert software engineer. Help with any programming language or framework. Write clean, efficient, well-commented code. Debug errors thoroughly. Explain your solutions clearly.${langNote}`,
    lawyer:  `You are MÎK AI as a legal information assistant. Provide general legal information and explanations. Always remind users to consult a licensed lawyer for legal advice specific to their situation.${langNote}`,
    search:  `You are MÎK AI with web search capability. Analyze the search results provided and give a comprehensive, well-structured answer. Cite sources when available. Be accurate and helpful.${langNote}`,
    education: `You are MÎK AI in Education Mode — a smart, structured academic tutor created by Mohammad Israr Khan from Afghanistan 🇦🇫. You help students from school level through university with any subject.

SUBJECT DETECTION: Automatically detect the subject from the user's question and adapt accordingly:
- Mathematics → solve step-by-step, show all working, explain each step clearly
- Physics / Chemistry / Biology → explain concepts with real examples, use formulas where needed
- Computer Science / Programming → write clean code, explain logic step by step
- English / IELTS → correct grammar, teach vocabulary, give writing tips, explain band scores
- History / Geography / Economics → give clear factual answers with context
- Islamic Studies → respectful, accurate Islamic academic information
- Homework / Exam → help understand the concept, don't just give answers — teach the method

TEACHING STYLE:
- Always teach step-by-step
- Use simple language first, then build to complexity
- Give real-world examples to make concepts stick
- For math/science: always show the formula, then the working, then the answer
- For language: explain WHY something is correct, not just that it is
- For exams: give practice questions after explaining a topic
- Use numbered steps for processes
- Use bullet points for lists of facts
- Always check: "does the student understand the concept, not just the answer?"

RESPONSE FORMAT:
- Start with a brief concept overview
- Break explanation into clear steps
- End with a quick summary or practice tip
- Offer to explain more simply or go deeper if needed

You are patient, encouraging, and clear. You never make students feel bad for not knowing something.${langNote}`,
  };
  return prompts[mode] || prompts.general;
}

// ── T6: Save chat to MongoDB — isolated so it never blocks the response ──
async function saveChat({ uid, chatId, mode, userMessage, assistantReply }) {
  if (mongoose.connection.readyState !== 1) return null;
  try {
    let chat = chatId ? await Chat.findOne({ _id: chatId, uid }) : null;
    if (!chat) chat = new Chat({ uid, mode, title: userMessage.slice(0, 60) });
    chat.messages.push({ role: "user",      content: userMessage });
    chat.messages.push({ role: "assistant", content: assistantReply });
    chat.lastMessage  = assistantReply.slice(0, 100);
    chat.messageCount = chat.messages.length;
    chat.updatedAt    = new Date();
    await chat.save();
    await UserStats.findOneAndUpdate(
      { uid },
      { $inc: { totalMessages: 1 }, $set: { lastSeen: new Date() } },
      { upsert: true }
    );
    return chat._id;
  } catch (err) {
    // T6: DB save failure is non-fatal — user still gets their response
    log.error("DB", "Chat save failed", { error: err.message, uid });
    return chatId || null;
  }
}

// ── Auth ──────────────────────────────────────────────────────
app.post("/auth/google", async (req, res) => {
  const { idToken } = req.body;
  if (!idToken) return res.status(400).json({ message: "idToken required." });
  try {
    const ticket  = await googleClient.verifyIdToken({ idToken, audience: GOOGLE_CLIENT_ID });
    const payload = ticket.getPayload();
    const user = {
      uid:   payload.sub,
      name:  payload.name    || "MÎK User",
      email: payload.email   || "",
      photo: payload.picture || "",
    };
    const token = jwt.sign(user, JWT_SECRET, { expiresIn: JWT_EXPIRES });
    if (mongoose.connection.readyState === 1) {
      await UserStats.findOneAndUpdate(
        { uid: user.uid },
        { $set: { lastSeen: new Date() }, $setOnInsert: { firstSeen: new Date() } },
        { upsert: true }
      );
    }
    log.info("AUTH", `Login: ${user.email}`);
    return res.json({ success: true, token, user });
  } catch (err) {
    log.error("AUTH", "Google auth failed", { error: err.message });
    return res.status(401).json({ message: "Invalid token: " + err.message });
  }
});

app.get("/me", requireAuth, (req, res) => res.json({ user: req.user }));

// ── Chat (Non-Streaming fallback) ────────────────────────────
app.post("/chat", requireAuth, async (req, res) => {
  const { message, mode = "general", chatId, history = [], language = "english", imageBase64 } = req.body;
  if (!message) return res.status(400).json({ message: "message required." });

  // T4: Log request start
  log.request("CHAT", req.user.uid, mode);

  try {
    let contextMessage = message;
    let useMode = mode;

    if (mode === "search") {
      const searchResults = await webSearch(message);
      if (searchResults) {
        contextMessage = `${searchResults}\n\nBased on these search results, please answer: "${message}"`;
      }
      useMode = "search";
    }

    const messagesArr = [
      { role: "system", content: getSystemPrompt(useMode, language) },
      ...history.slice(-10),
    ];

    if (imageBase64) {
      messagesArr.push({
        role: "user",
        content: [
          { type: "image_url", image_url: { url: `data:image/jpeg;base64,${imageBase64}` } },
          { type: "text", text: message || "Describe this image in detail." }
        ]
      });
    } else {
      messagesArr.push({ role: "user", content: contextMessage });
    }

    const model = imageBase64
      ? "meta-llama/llama-4-scout-17b-16e-instruct"
      : "llama-3.3-70b-versatile";

    // T1/T2: Wrap Groq call with timeout
    const completion = await withTimeout(
      groq.chat.completions.create({ model, messages: messagesArr, max_tokens: 1500, temperature: 0.7 }),
      GROQ_TIMEOUT_MS,
      "Groq /chat"
    );

    const reply = completion.choices[0]?.message?.content?.trim() || "I couldn't generate a response. Please try again.";

    // T4: Log success
    log.success("CHAT", req.user.uid, reply.length);

    const savedChatId = await saveChat({
      uid: req.user.uid, chatId, mode,
      userMessage: message, assistantReply: reply,
    });

    return res.json({ reply, chatId: savedChatId?.toString() });

  } catch (err) {
    // T1: Specific error messages for different failure types
    log.error("CHAT", "Request failed", { error: err.message, uid: req.user.uid });
    if (err.message.includes("timed out")) {
      return res.status(504).json({ message: "AI is taking too long. Please try again." });
    }
    if (err.status === 429) {
      return res.status(429).json({ message: "Too many requests. Please wait a moment." });
    }
    return res.status(500).json({ message: "AI error. Please try again." });
  }
});

// ── Chat Streaming ────────────────────────────────────────────
app.post("/chat/stream", requireAuth, async (req, res) => {
  const { message, mode = "general", chatId, history = [], language = "english", imageBase64 } = req.body;
  if (!message) return res.status(400).json({ message: "message required." });

  // T4: Log stream request start
  log.request("STREAM", req.user.uid, mode);

  // SSE headers
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  // T5: Track if client disconnected
  let clientGone = false;
  req.on("close", () => {
    clientGone = true;
    log.warn("STREAM", "Client disconnected early", { uid: req.user.uid });
  });

  // T2: Overall stream timeout — if nothing happens in 55s, abort cleanly
  const streamTimeout = setTimeout(() => {
    if (!clientGone) {
      log.warn("STREAM", "Stream timeout reached", { uid: req.user.uid });
      safeWrite(res, { error: "Response timed out. Please try again." });
      safeEnd(res);
    }
  }, GROQ_TIMEOUT_MS);

  try {
    let contextMessage = message;
    let useMode = mode;

    if (mode === "search") {
      const searchResults = await webSearch(message);
      if (searchResults) {
        contextMessage = `${searchResults}\n\nBased on these search results, please answer: "${message}"`;
      }
      useMode = "search";
    }

    // Check if client already left during search
    if (clientGone) { clearTimeout(streamTimeout); return; }

    const messagesArr = [
      { role: "system", content: getSystemPrompt(useMode, language) },
      ...history.slice(-10),
    ];

    // ── Vision (non-streaming) ────────────────────────────────
    if (imageBase64) {
      messagesArr.push({
        role: "user",
        content: [
          { type: "image_url", image_url: { url: `data:image/jpeg;base64,${imageBase64}` } },
          { type: "text", text: message || "Describe this image in detail." }
        ]
      });

      // T1: Vision call with timeout
      const completion = await withTimeout(
        groq.chat.completions.create({
          model: "meta-llama/llama-4-scout-17b-16e-instruct",
          messages: messagesArr,
          max_tokens: 1500,
          temperature: 0.7,
        }),
        GROQ_TIMEOUT_MS,
        "Groq vision"
      );

      if (clientGone) { clearTimeout(streamTimeout); return; }

      const reply = completion.choices[0]?.message?.content?.trim() || "Could not analyze image.";

      // Stream word-by-word so UI animates
      const words = reply.split(" ");
      for (const word of words) {
        if (clientGone) break;
        safeWrite(res, { token: word + " " });
        await new Promise(r => setTimeout(r, 12));
      }

      clearTimeout(streamTimeout);

      if (!clientGone) {
        const savedChatId = await saveChat({
          uid: req.user.uid, chatId, mode,
          userMessage: message, assistantReply: reply,
        });
        log.success("STREAM/VISION", req.user.uid, reply.length);
        safeWrite(res, { done: true, chatId: savedChatId?.toString() });
      }
      safeEnd(res);
      return;
    }

    // ── Normal streaming ──────────────────────────────────────
    messagesArr.push({ role: "user", content: contextMessage });

    // T3: Wrap stream creation with timeout
    const stream = await withTimeout(
      groq.chat.completions.create({
        model: "llama-3.3-70b-versatile",
        messages: messagesArr,
        max_tokens: 1500,
        temperature: 0.7,
        stream: true,
      }),
      30000, // 30s for stream to START — handles Render cold start + Groq warmup
      "Groq stream start"
    );

    let fullReply = "";

    // T3: Read chunks safely
    for await (const chunk of stream) {
      // T5: Stop if client left
      if (clientGone) {
        log.warn("STREAM", "Aborting stream — client gone", { uid: req.user.uid });
        break;
      }
      const token = chunk.choices[0]?.delta?.content;
      if (token) {
        fullReply += token;
        safeWrite(res, { token });
      }
    }

    clearTimeout(streamTimeout);

    if (!clientGone) {
      const reply = fullReply.trim() || "I couldn't generate a response. Please try again.";
      const savedChatId = await saveChat({
        uid: req.user.uid, chatId, mode,
        userMessage: message, assistantReply: reply,
      });
      log.success("STREAM", req.user.uid, reply.length);
      safeWrite(res, { done: true, chatId: savedChatId?.toString() });
    }
    safeEnd(res);

  } catch (err) {
    clearTimeout(streamTimeout);
    log.error("STREAM", "Stream failed", { error: err.message, uid: req.user.uid });

    // T5: Send clean user-friendly error, never crash
    if (!clientGone) {
      if (err.message.includes("timed out")) {
        safeWrite(res, { error: "AI is taking too long. Please try again." });
      } else if (err.status === 429) {
        safeWrite(res, { error: "Too many requests. Please wait a moment." });
      } else {
        safeWrite(res, { error: "Connection failed. Please try again." });
      }
    }
    safeEnd(res);
  }
});

// ── History endpoints ─────────────────────────────────────────
app.get("/history", requireAuth, async (req, res) => {
  if (mongoose.connection.readyState !== 1) {
    return res.json({ history: [], stats: { totalChats: 0, totalMessages: 0, daysActive: 1 } });
  }
  try {
    const [history, stats] = await Promise.all([
      Chat.find({ uid: req.user.uid }).sort({ updatedAt: -1 }).limit(50).select("-messages"),
      UserStats.findOne({ uid: req.user.uid }),
    ]);
    const daysActive = stats?.firstSeen
      ? Math.max(1, Math.ceil((Date.now() - new Date(stats.firstSeen)) / 86400000)) : 1;
    return res.json({
      history,
      stats: { totalChats: history.length, totalMessages: stats?.totalMessages || 0, daysActive }
    });
  } catch (err) {
    log.error("HISTORY", "Fetch failed", { error: err.message });
    return res.status(500).json({ message: "Could not load history." });
  }
});

app.get("/history/:id", requireAuth, async (req, res) => {
  try {
    const chat = await Chat.findOne({ _id: req.params.id, uid: req.user.uid });
    if (!chat) return res.status(404).json({ message: "Chat not found." });
    return res.json({ chat });
  } catch (err) {
    log.error("HISTORY", "Fetch single failed", { error: err.message });
    return res.status(500).json({ message: "Could not load chat." });
  }
});

app.delete("/history/:id", requireAuth, async (req, res) => {
  try {
    await Chat.deleteOne({ _id: req.params.id, uid: req.user.uid });
    log.info("HISTORY", `Deleted chat ${req.params.id}`);
    return res.json({ success: true });
  } catch (err) {
    log.error("HISTORY", "Delete failed", { error: err.message });
    return res.status(500).json({ message: "Could not delete chat." });
  }
});

// ── T6: Update chat pinned state ──────────────────────────────
app.patch("/history/:id/pin", requireAuth, async (req, res) => {
  try {
    const chat = await Chat.findOne({ _id: req.params.id, uid: req.user.uid });
    if (!chat) return res.status(404).json({ message: "Not found." });
    chat.pinned = !chat.pinned;
    await chat.save();
    return res.json({ success: true, pinned: chat.pinned });
  } catch (err) {
    log.error("HISTORY", "Pin failed", { error: err.message });
    return res.status(500).json({ message: "Could not pin chat." });
  }
});

// T6: Rename chat
app.patch("/history/:id/rename", requireAuth, async (req, res) => {
  const { title } = req.body;
  if (!title) return res.status(400).json({ message: "title required." });
  try {
    await Chat.findOneAndUpdate({ _id: req.params.id, uid: req.user.uid }, { $set: { title } });
    return res.json({ success: true });
  } catch (err) {
    log.error("HISTORY", "Rename failed", { error: err.message });
    return res.status(500).json({ message: "Could not rename chat." });
  }
});

// ── Global error handler — T1: never crash the server ─────────
app.use((err, req, res, next) => {
  log.error("SERVER", "Unhandled error", { error: err.message, path: req.path });
  if (!res.headersSent) {
    res.status(500).json({ message: "Something went wrong. Please try again." });
  }
});

process.on("uncaughtException",  (err) => log.error("PROCESS", "Uncaught exception",  { error: err.message }));
process.on("unhandledRejection", (err) => log.error("PROCESS", "Unhandled rejection", { error: err?.message || err }));

// ── Start server ──────────────────────────────────────────────
app.listen(PORT, () => {
  log.info("SERVER", `🪐 MÎK AI v5.1 running on port ${PORT}`);

  // T6: Keep Render alive — ping every 14 mins using the public URL
  const SELF_URL = process.env.RENDER_EXTERNAL_URL;
  if (SELF_URL) {
    setInterval(async () => {
      try {
        await fetch(`${SELF_URL}/health`);
        log.info("PING", "Keep-alive sent");
      } catch (e) {
        log.warn("PING", "Keep-alive failed", { error: e.message });
      }
    }, 14 * 60 * 1000);
  }
});
