import express from "express";
import path from "path";
import fs from "fs";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";
import nodemailer from "nodemailer";
import { Firestore, FieldValue } from "@google-cloud/firestore";
import { Storage } from "@google-cloud/storage";
import multer from "multer";
import crypto from "crypto";
import { humanConfidence } from "./src/authenticity";
import { SecondInterviewGuide, SecondInterviewScores } from "./src/types";

dotenv.config();

const MAIL_FROM = `"Ellianos Coffee" <${process.env.EMAIL_USER}>`;

const app = express();
app.set("trust proxy", true);

// Protect endpoints with payload size limits (allow up to 25mb for base64 live interview audio chunks)
app.use(express.json({ limit: "25mb" }));

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_PASSCODE = (process.env.ADMIN_PASSCODE || "ellianos2024").trim();

// Setup Storage
let storageClient: Storage | null = null;
const ONBOARDING_BUCKET = process.env.ONBOARDING_BUCKET?.trim();
try {
  if (ONBOARDING_BUCKET) {
    storageClient = new Storage();
    console.log(`[Storage] Initialized Cloud Storage for Onboarding (Bucket: ${ONBOARDING_BUCKET})`);
  }
} catch (err) {
  console.warn("[Storage] Could not initialize Cloud Storage client:", err);
  storageClient = null;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
});

// In-memory rate limiting mechanism per IP + route
interface RateLimitRecord {
  count: number;
  resetTime: number;
}
const rateLimitStore = new Map<string, RateLimitRecord>();

setInterval(() => {
  const now = Date.now();
  for (const [key, record] of rateLimitStore) {
    if (now > record.resetTime) rateLimitStore.delete(key);
  }
}, 10 * 60 * 1000).unref();

function createRateLimiter(windowMs: number, maxRequests: number, message: string) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const key = `${ip}:${req.originalUrl || req.baseUrl || req.path}`;
    const now = Date.now();

    const record = rateLimitStore.get(key);
    if (!record || now > record.resetTime) {
      rateLimitStore.set(key, { count: 1, resetTime: now + windowMs });
      return next();
    }

    if (record.count >= maxRequests) {
      return res.status(429).json({ error: message });
    }

    record.count += 1;
    return next();
  };
}

const adminVerifyLimiter = createRateLimiter(15 * 60 * 1000, 15, "Demasiados intentos fallidos. Por favor espere unos minutos.");
const chatLimiter = createRateLimiter(60 * 1000, 30, "Too many chat requests. Please slow down.");
const sessionSyncLimiter = createRateLimiter(60 * 1000, 60, "Too many sync requests. Please slow down.");
const evaluateLimiter = createRateLimiter(10 * 60 * 1000, 5, "Too many evaluation requests. Please wait before submitting again.");
const adminFollowUpLimiter = createRateLimiter(60 * 60 * 1000, 10, "Too many follow-up emails sent. Please try again later (maximum 10 per hour).");
const secondInterviewGuideLimiter = createRateLimiter(60 * 60 * 1000, 10, "Demasiadas solicitudes de generación de guía. Por favor intente más tarde.");
const findIncompleteLimiter = createRateLimiter(15 * 60 * 1000, 10, "Too many search requests. Please try again in 15 minutes.");
const adminOnboardingLimiter = createRateLimiter(60 * 60 * 1000, 10, "Too many onboarding invites sent. Please try again later (maximum 10 per hour).");
const liveInterviewAnalyzeLimiter = createRateLimiter(60 * 60 * 1000, 400, "Too many live interview analyze requests. Please try again later (maximum 120 per hour).");
const liveInterviewProbeLimiter = createRateLimiter(60 * 60 * 1000, 60, "Too many probe question requests. Please try again later.");
const liveInterviewFinalEvalLimiter = createRateLimiter(60 * 60 * 1000, 20, "Too many final evaluation requests. Please try again later (maximum 20 per hour).");
const liveInterviewCrossEvalLimiter = createRateLimiter(60 * 60 * 1000, 20, "Too many cross-position evaluation requests. Please try again later (maximum 20 per hour).");
const appointmentAdminLimiter = createRateLimiter(15 * 60 * 1000, 100, "Too many appointment requests. Please wait a few minutes.");
const appointmentCandidateLimiter = createRateLimiter(15 * 60 * 1000, 60, "Too many appointment requests. Please wait a few minutes.");

// Centralized admin authentication verification helper
function verifyAdminAccess(provided: string | undefined, res: express.Response): boolean {
  const cleanProvided = (provided || "").trim();
  if (!cleanProvided || cleanProvided !== ADMIN_PASSCODE) {
    res.status(401).json({ error: "Contraseña incorrecta. Acceso denegado." });
    return false;
  }
  return true;
}

// Local fallback storage directory & file
const DATA_DIR = path.join(process.cwd(), "data");
const SESSIONS_FILE = path.join(DATA_DIR, "interviews.json");

function ensureLocalDataFile() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(SESSIONS_FILE)) {
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify([]), "utf-8");
  }
}

// Load firebase config if available
let firebaseConfig: any = null;
try {
  if (fs.existsSync(path.join(process.cwd(), "firebase-applet-config.json"))) {
    firebaseConfig = JSON.parse(fs.readFileSync(path.join(process.cwd(), "firebase-applet-config.json"), "utf-8"));
  }
} catch (e) {
  console.warn("[Storage] Could not read firebase-applet-config.json:", e);
}

function handleFirestoreError(context: string, e: any) {
  if (e?.code === 7 || e?.message?.includes('PERMISSION_DENIED')) {
    if (!isProductionService()) {
      console.warn(`[Storage] ${context}: Permission denied (Firestore API not enabled or configured). Falling back to local storage.`);
      firestoreClient = null;
    } else {
      console.error(`[Storage] ${context}: Permission denied in production; keeping firestoreClient active:`, e?.message || e);
    }
  } else {
    console.warn(`[Storage] ${context}:`, e.message || e);
  }
}

// Initialize Firestore for durable Cloud persistence across all environments
let firestoreClient: Firestore | null = null;
try {
  const options: any = { ignoreUndefinedProperties: true };
  if (firebaseConfig?.projectId) {
    options.projectId = firebaseConfig.projectId;
  }
  if (firebaseConfig?.firestoreDatabaseId) {
    options.databaseId = firebaseConfig.firestoreDatabaseId;
  }
  firestoreClient = new Firestore(options);
  console.log(`[Storage] Initialized Cloud Firestore persistence (Project: ${firebaseConfig?.projectId || 'default'}, DB: ${firebaseConfig?.firestoreDatabaseId || '(default)'})`);
} catch (fsErr) {
  handleFirestoreError('Could not initialize Firestore client', fsErr);
  firestoreClient = null;
}

function getLocalSessions(): any[] {
  ensureLocalDataFile();
  try {
    const raw = fs.readFileSync(SESSIONS_FILE, "utf-8");
    return JSON.parse(raw);
  } catch (err) {
    console.error("[LocalStorage] Error reading local file:", err);
    return [];
  }
}

function saveLocalSessions(sessions: any[]) {
  ensureLocalDataFile();
  try {
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(sessions, null, 2), "utf-8");
  } catch (err) {
    console.error("[LocalStorage] Error writing local file:", err);
  }
}

// Unified Async Storage layer (Firestore with automatic Local Fallback & Two-way sync)
async function syncLocalToFirestoreIfEmpty() {
  if (!firestoreClient) return;
  try {
    const snapshot = await firestoreClient.collection("interviews").limit(1).get();
    if (snapshot.empty) {
      const local = getLocalSessions();
      if (local.length > 0) {
        console.log(`[Storage] Seeding ${local.length} existing local interviews to Cloud Firestore...`);
        for (const item of local) {
          await firestoreClient.collection("interviews").doc(item.id).set(item, { merge: true });
        }
        console.log("[Storage] Cloud Firestore seeded successfully.");
      }
    }
  } catch (e) {
    handleFirestoreError('Cloud Firestore initial check', e);
  }
}
syncLocalToFirestoreIfEmpty();

async function getStoredSessions(): Promise<any[]> {
  if (firestoreClient) {
    try {
      const snapshot = await firestoreClient.collection("interviews").get();
      const sessions: any[] = [];
      snapshot.forEach((docSnap) => {
        sessions.push(docSnap.data());
      });
      return sessions.sort((a, b) => {
        const tA = a.date ? new Date(a.date).getTime() : 0;
        const tB = b.date ? new Date(b.date).getTime() : 0;
        return tB - tA;
      });
    } catch (fsErr) {
      handleFirestoreError('Firestore read error', fsErr);
    }
  }
  return getLocalSessions();
}

async function getSessionById(id: string): Promise<any | null> {
  if (!id) return null;
  if (firestoreClient) {
    try {
      const docSnap = await firestoreClient.collection("interviews").doc(id).get();
      if (docSnap.exists) {
        return docSnap.data();
      }
    } catch (fsErr) {
      handleFirestoreError(`Firestore getSessionById(${id}) error`, fsErr);
    }
  }
  const sessions = getLocalSessions();
  return sessions.find((s: any) => s.id === id) || null;
}

function sanitizeSessionMessages(messages: any[]): any[] {
  if (!Array.isArray(messages)) return [];
  return messages.map((m) => {
    if (!m || typeof m !== "object") return m;
    const sanitizedMsg: any = {
      role: m.role === "model" ? "model" : "user",
      parts: Array.isArray(m.parts)
        ? m.parts.map((p: any) => ({ text: typeof p?.text === "string" ? p.text : "" }))
        : [{ text: "" }],
    };

    if (m.metrics && typeof m.metrics === "object") {
      const {
        typingDurationMs,
        keystrokes,
        maxInsertChunk,
        responseDelayMs,
        tabSwitches,
        wpm,
        pasteAttempts,
        lowConfidenceWarned,
      } = m.metrics;

      const sanitizedMetrics: any = {};
      if (typeof typingDurationMs === "number" && !isNaN(typingDurationMs)) sanitizedMetrics.typingDurationMs = typingDurationMs;
      if (typeof keystrokes === "number" && !isNaN(keystrokes)) sanitizedMetrics.keystrokes = keystrokes;
      if (typeof maxInsertChunk === "number" && !isNaN(maxInsertChunk)) sanitizedMetrics.maxInsertChunk = maxInsertChunk;
      if (typeof responseDelayMs === "number" && !isNaN(responseDelayMs)) sanitizedMetrics.responseDelayMs = responseDelayMs;
      if (typeof tabSwitches === "number" && !isNaN(tabSwitches)) sanitizedMetrics.tabSwitches = tabSwitches;
      if (typeof wpm === "number" && !isNaN(wpm)) sanitizedMetrics.wpm = wpm;
      if (typeof pasteAttempts === "number" && !isNaN(pasteAttempts)) sanitizedMetrics.pasteAttempts = pasteAttempts;
      if (typeof lowConfidenceWarned === "boolean") sanitizedMetrics.lowConfidenceWarned = lowConfidenceWarned;

      if (Object.keys(sanitizedMetrics).length > 0) {
        const textLen = sanitizedMsg.parts?.[0]?.text?.length || 0;
        const computedConf = humanConfidence(sanitizedMetrics, textLen);
        if (computedConf !== null) {
          sanitizedMetrics.humanConfidence = computedConf;
        }
        sanitizedMsg.metrics = sanitizedMetrics;
      }
    }

    return sanitizedMsg;
  });
}

async function upsertSession(session: any): Promise<void> {
  if (!session || !session.id) return;
  
  if (session.candidateInfo && session.candidateInfo.email) {
    session.candidateInfo.email = session.candidateInfo.email.toLowerCase().trim();
  }

  const safeSession: any = {
    ...session,
    messages: sanitizeSessionMessages(session.messages),
    date: session.date || new Date().toISOString(),
  };

  if (session.deletedAt === null) {
    safeSession.deletedAt = null;
  } else if (typeof session.deletedAt === "string") {
    safeSession.deletedAt = session.deletedAt;
  }

  const isLiveInterviewDeleted = session.liveInterview === null;

  // Always keep local disk in sync as fallback
  const sessions = getLocalSessions();
  const idx = sessions.findIndex((s) => s.id === safeSession.id);
  if (idx >= 0) {
    sessions[idx] = { ...sessions[idx], ...safeSession };
    if (safeSession.deletedAt === null) {
      delete sessions[idx].deletedAt;
    }
    if (isLiveInterviewDeleted) {
      delete sessions[idx].liveInterview;
    }
  } else {
    if (safeSession.deletedAt === null) {
      delete safeSession.deletedAt;
    }
    if (isLiveInterviewDeleted) {
      delete safeSession.liveInterview;
    }
    sessions.unshift(safeSession);
  }
  saveLocalSessions(sessions);

  // Write to Cloud Firestore
  if (firestoreClient) {
    try {
      if (isLiveInterviewDeleted) {
        safeSession.liveInterview = FieldValue.delete();
      }
      await firestoreClient.collection("interviews").doc(safeSession.id).set(safeSession, { merge: true });
    } catch (fsErr) {
      handleFirestoreError('Firestore write error', fsErr);
    }
  }
}

async function deleteStoredSession(id: string): Promise<{ success: boolean }> {
  let sessions = getLocalSessions();
  sessions = sessions.filter((s) => s.id !== id);
  saveLocalSessions(sessions);

  if (firestoreClient) {
    try {
      await firestoreClient.collection("interviews").doc(id).delete();
    } catch (fsErr) {
      handleFirestoreError('Firestore delete error', fsErr);
    }
  }

  return { success: true };
}

// Initialize Gemini API
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

// Valid Gemini models prioritized by performance
const RESILIENT_MODELS_POOL = [
  "gemini-flash-latest",
  "gemini-flash-lite-latest",
  "gemini-2.5-flash",
];

const INTERVIEW_QUESTIONS: Record<string, string[]> = {
  "Barista": [
    "What made you interested in applying for a Barista position with Ellianos Coffee?",
    "Our drive-thru moves very fast during morning rush hours. How do you maintain a positive, energetic attitude when there is a long line of cars?",
    "Have you previously worked as a barista or in a job where you personally prepared espresso-based drinks (lattes, cappuccinos, macchiatos) using commercial coffee equipment?",
    "Working in an 800 sq ft double drive-thru kiosk means space is tight and teamwork is crucial. Can you describe how you communicate with coworkers in tight spaces?",
    "Punctuality is critical for our morning opening shifts. Do you have reliable transportation and flexibility for morning or weekend hours?",
    "How do you handle a situation where a customer is unhappy with their coffee or espresso drink?",
    "CRISIS SCENARIO: You are operating window A's espresso station. Through the headset, an order for window B comes in with three complex Lotus Edge energy drinks and two hot grits bowls. Simultaneously, the car in front of you honks asking for extra napkins. Walk me through your exact thought process to prioritize these tasks.",
    "Do you have any experience with physical stamina tasks, such as standing for long shifts or lifting milk crates up to 30 lbs?",
    "What is one skill or strength you bring that will help make the new Lehigh Acres location successful?"
  ],
  "Shift Leader": [
    "What motivated you to apply for the Shift Leader role at our new Lehigh Acres location?",
    "How do you keep baristas motivated and focused during high-volume peak rush periods?",
    "If an espresso machine or grinder experiences a technical issue during a busy rush, how do you manage the team and customer expectations?",
    "Tell me about a time you had to address a team member who arrived late or was not following speed-of-service standards.",
    "CRISIS SCENARIO: You are operating window A's espresso station. Through the headset, an order for window B comes in with three complex Lotus Edge energy drinks and two hot grits bowls. Simultaneously, the car in front of you honks asking for napkins. Walk me through your exact thought process to prioritize these tasks as the leader on shift.",
    "How do you manage cash register balancing, inventory restocking, and safety protocols before closing?",
    "What is your leadership style when training brand-new team members who have never worked in a coffee drive-thru before?"
  ],
  "Store Manager": [
    "What interests you most about leading the brand-new Ellianos Coffee store in Lehigh Acres as Store Manager?",
    "How do you balance drive-thru speed of service with high Italian-quality standards and waste control?",
    "Describe your strategy for building and retaining a high-performing team of shift leaders and baristas.",
    "How do you approach labor scheduling and inventory management to optimize store profitability and minimize product waste?",
    "CRISIS SCENARIO: You are on the floor during peak morning rush. A key piece of refrigeration fails, window times exceed target by 2 minutes, and a customer at window A demands to speak with the manager. How do you prioritize and direct your team?",
    "What key performance indicators (KPIs) do you track daily to measure the operational health of a store?"
  ]
};

function generateLocalInterviewResponse(position: string, history: any[], candidateInfo: any): string {
  const candidateName = candidateInfo?.name || "there";
  const userMessages = history.filter((m: any) => m.role === "user");
  const modelMessages = history.filter((m: any) => m.role === "model");
  const questions = INTERVIEW_QUESTIONS[position] || INTERVIEW_QUESTIONS["Barista"];

  // First message: Welcoming & Mandatory Guidelines
  if (modelMessages.length === 0) {
    return `Hello ${candidateName}! Welcome to your interview with Ellianos Coffee for our brand-new Lehigh Acres location. We are excited to have you apply to join our team!\n\nBefore we begin, here are a few important guidelines:\n* You can finish and submit your application at **any time** by clicking the **"Submit"** button on your screen.\n* You can also let me know right here in the chat whenever you would like to conclude.\n* The full interview consists of up to **25 questions**, asked one at a time.\n\nLet's start with our first question:\n\n**${questions[0]}**`;
  }

  const lastUserText = userMessages[userMessages.length - 1]?.parts?.[0]?.text?.toLowerCase() || "";

  // Check if candidate wants to end early
  if (
    lastUserText.includes("finish") ||
    lastUserText.includes("submit") ||
    lastUserText.includes("done") ||
    lastUserText.includes("terminate") ||
    lastUserText.includes("conclude") ||
    lastUserText.includes("terminar") ||
    lastUserText.includes("finalizar")
  ) {
    return `Thank you so much, ${candidateName}. We have captured all of your responses for the ${position} position at our Lehigh Acres location. Whenever you are ready, please click the **"Submit"** button on your screen to send your completed application to our hiring team!`;
  }

  // Check if candidate is asking about compensation, benefits, or employment policies
  const asksAboutPoliciesOrPay =
    lastUserText.includes("how much") ||
    lastUserText.includes("pay") ||
    lastUserText.includes("salary") ||
    lastUserText.includes("wage") ||
    lastUserText.includes("benefit") ||
    lastUserText.includes("free drink") ||
    lastUserText.includes("discount") ||
    lastUserText.includes("cuanto pagan") ||
    lastUserText.includes("cuánto pagan") ||
    lastUserText.includes("sueldo") ||
    lastUserText.includes("salario") ||
    lastUserText.includes("bebidas gratis") ||
    lastUserText.includes("propina") ||
    lastUserText.includes("tips");

  // Pick next question
  const questionIndex = modelMessages.length;
  if (questionIndex >= questions.length || questionIndex >= 25) {
    return `Thank you, ${candidateName}! You have successfully answered all the core interview questions for the ${position} role. Please review your answers and click the **"Submit"** button to finalize your application and submit it to our management team.`;
  }

  const nextQuestion = questions[questionIndex];
  if (asksAboutPoliciesOrPay) {
    return `Thank you for asking, ${candidateName}. Details regarding compensation, benefits, schedules, and employment policies are reviewed directly by our Human Resources team later in the hiring process. Let's continue with the interview:\n\n**${nextQuestion}**`;
  }
  return `Thank you for sharing that, ${candidateName}. That gives us great insight into how you work.\n\n**${nextQuestion}**`;
}

// Honest fallback evaluation without invented scores or fake HR signatures
function generateLocalEvaluation(session: any): string {
  const { position, candidateInfo, messages } = session;
  const candidateName = candidateInfo?.name || "Candidate";
  const userResponses = (messages || []).filter((m: any) => m.role === "user");
  const totalAnswers = userResponses.length;

  const responsesWithMetrics = userResponses.filter((m: any) => m.metrics);
  let authenticityBlock = "";

  if (responsesWithMetrics.length > 0) {
    const scores: { index: number; score: number }[] = responsesWithMetrics.map((m: any, i: number) => {
      const textLen = m.parts?.[0]?.text?.length || 0;
      const score = typeof m.metrics.humanConfidence === "number"
        ? m.metrics.humanConfidence
        : (humanConfidence(m.metrics, textLen) ?? 100);
      return { index: i + 1, score };
    });

    const avgConfidence = Math.round(scores.reduce((sum, item) => sum + item.score, 0) / scores.length);
    const minItem = scores.reduce((min, curr) => curr.score < min.score ? curr : min, scores[0]);

    authenticityBlock = `### Authenticity Signals
- **Confianza promedio de autoría humana:** ${avgConfidence}%
- **Respuesta con menor confianza:** Respuesta #${minItem.index} (${minItem.score}%)
- **Métricas:** Consulte el panel de RRHH para ver detalles de velocidad de escritura (WPM), cambios de pestaña e intentos de pegado por respuesta.`;
  } else {
    authenticityBlock = `### Authenticity Signals
- **Confianza de autoría humana:** Sin datos de telemetría.
- **Métricas:** No se registraron datos de telemetría en esta sesión.`;
  }

  const baristaBlock = (position || "Barista") === "Barista" ? `

### Coffee Experience Claimed & Training Needs
- **Coffee Experience Claimed**: Pending manual review of transcript (None / Limited / Moderate / Significant — no previous experience required).
- **Hands-on Tasks Claimed**: To be reviewed from transcript (drinks prepared, commercial machine, milk steaming, espresso pulling vs register).
- **Note for In-Person Interviewer**: Esta experiencia fue declarada online y NO ha sido verificada técnicamente. Realizar preguntas técnicas y/o prueba práctica en la 2ª entrevista para validar.
- **Estimated onboarding time / training focus**: To be calibrated during the in-person interview.` : "";

  return `# Candidate Interview Record (Manual Review Required)

**Candidate Name:** ${candidateName}  
**Position:** ${position || "Barista"}, Ellianos Coffee (Lehigh Acres, FL)  
**Contact:** ${candidateInfo?.phone || "N/A"} | ${candidateInfo?.email || "N/A"}  
**Date:** ${new Date().toLocaleDateString()}  
**Responses Captured:** ${totalAnswers}  

---

### AI Evaluation Status: Unavailable
La evaluación con IA no estaba disponible en el momento del envío. No se generó puntaje ni recomendación automática. Por favor revise la transcripción completa manualmente para evaluar la idoneidad del candidato.

${authenticityBlock}${baristaBlock}`;
}

async function generateContentWithInfiniteResilience(request: any) {
  const primaryModel = request.model || RESILIENT_MODELS_POOL[0];
  const modelsToTry = [...new Set([primaryModel, ...RESILIENT_MODELS_POOL])];
  let lastError: any = null;
  const timeoutMs = request.timeoutMs || 25000;

  for (const model of modelsToTry) {
    const currentRequest = { ...request, model };
    delete currentRequest.timeoutMs;

    try {
      console.log(`[AI Engine] Dispatching request with model: ${model}`);
      
      const requestPromise = ai.models.generateContent(currentRequest);
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`Timeout: ${model} exceeded ${timeoutMs}ms response window`)), timeoutMs)
      );

      const response: any = await Promise.race([requestPromise, timeoutPromise]);
      if (response && response.text) {
        console.log(`[AI Engine] Generation successful using ${model}`);
        return response;
      }
    } catch (error: any) {
      lastError = error;
      const errorMsg = error?.message || error?.status || "API Error";
      console.log(`[AI Engine] Model ${model} unavailable (${errorMsg}). Trying next fallback...`);
      
      if (typeof errorMsg === "string" && errorMsg.includes("exceeded its monthly spending cap")) {
        break;
      }

      const retryDelayStr = error?.error?.details?.find?.((d: any) => d?.retryDelay)?.retryDelay || error?.details?.[0]?.retryDelay;
      if (retryDelayStr && typeof retryDelayStr === "string") {
        const seconds = parseInt(retryDelayStr.replace(/[^0-9]/g, ""), 10);
        if (!isNaN(seconds) && seconds > 0 && seconds <= 2) {
          console.log(`[AI Engine] Short delay detected (${seconds}s). Waiting...`);
          await new Promise((r) => setTimeout(r, seconds * 1000));
        }
      }
      continue;
    }
  }

  throw lastError || new Error(`AI Engine Quota Exceeded`);
}

function formatGeminiError(error: any, lang: string = "es"): string {
  const raw = String(error?.message || error || "");
  const isEn = lang === "en";
  if (raw.includes("exceeded its monthly spending cap")) {
    return isEn
      ? "Gemini API monthly spending cap reached for this project (HTTP 429). Please increase your spend cap at https://ai.studio/spend or update GEMINI_API_KEY."
      : "Se alcanzó el límite de gasto mensual de Gemini API en este proyecto (HTTP 429). Por favor aumenta el límite en https://ai.studio/spend o actualiza la clave GEMINI_API_KEY.";
  }
  if (raw.includes("RESOURCE_EXHAUSTED") || raw.includes("429") || raw.includes("Quota Exceeded")) {
    return isEn
      ? "Gemini API quota exceeded (HTTP 429). Please wait a moment or check your project quota at https://ai.studio/spend."
      : "Cuota de Gemini API agotada temporalmente (HTTP 429). Espera unos segundos o verifica tu cuota en https://ai.studio/spend.";
  }
  return raw || (isEn ? "An error occurred while communicating with the AI service." : "Ocurrió un error al comunicarse con el servicio de IA.");
}

function formatGuideAsPlainText(guide: SecondInterviewGuide, lang: string = 'en'): string {
  const isEn = lang === 'en';
  let out = isEn ? `=== SECOND INTERVIEW GUIDE ===\n\n` : `=== GUÍA PARA SEGUNDA ENTREVISTA ===\n\n`;
  out += isEn ? `NEURALGIC FOCUS POINTS:\n` : `PUNTOS DE ENFOQUE A VERIFICAR:\n`;
  (guide.focusPoints || []).forEach((pt, i) => {
    out += `${i + 1}. ${pt}\n`;
  });
  out += isEn ? `\nINTERVIEWER TIPS:\n` : `\nCONSEJOS PARA EL ENTREVISTADOR:\n`;
  (guide.interviewerTips || []).forEach((tip) => {
    out += `* ${tip}\n`;
  });
  const totalMins = (guide.blocks || []).reduce((acc, b) => acc + (b.minutes || 0), 0);
  out += isEn ? `\nINTERVIEW BLOCKS (${totalMins} MINUTES TOTAL):\n` : `\nBLOQUES DE LA ENTREVISTA (${totalMins} MINUTOS TOTAL):\n`;
  (guide.blocks || []).forEach((block, bIdx) => {
    out += `\n------------------------------------------------------------\n`;
    out += isEn
      ? `BLOCK ${bIdx + 1}: ${block.title.toUpperCase()} (${block.minutes} min) ${block.mustPass ? "[MUST PASS]" : "[FORMATIVE / OP]"}\nGoal: ${block.goal}\n\n`
      : `BLOQUE ${bIdx + 1}: ${block.title.toUpperCase()} (${block.minutes} min) ${block.mustPass ? "[ELIMINATORIO / MUST PASS]" : "[FORMATIVO / OP]"}\nObjetivo: ${block.goal}\n\n`;
    const bQuestions = (guide.questions || []).filter((q) => (block.questionIds || []).includes(q.id));
    bQuestions.forEach((q, qIdx) => {
      out += isEn
        ? `Question ${bIdx + 1}.${qIdx + 1} [${(q.language || "en").toUpperCase()}]: "${q.text}"\n  - Purpose: ${q.purpose}\n  - Listen for: ${(q.listenFor || []).join("; ")}\n  - Red flags: ${(q.redFlags || []).join("; ")}\n\n`
        : `Pregunta ${bIdx + 1}.${qIdx + 1} [${(q.language || "es").toUpperCase()}]: "${q.text}"\n  - Propósito: ${q.purpose}\n  - Escuchar (Buena señal): ${(q.listenFor || []).join("; ")}\n  - Alertas (Red Flags): ${(q.redFlags || []).join("; ")}\n\n`;
    });
  });
  out += `------------------------------------------------------------\n`;
  out += isEn ? `DECISION CRITERIA:\n` : `CRITERIOS DE DECISIÓN:\n`;
  out += isEn ? `* Hire: ${guide.decision?.hire || "N/A"}\n` : `* Contratar: ${guide.decision?.hire || "N/A"}\n`;
  out += isEn ? `* Third Conversation: ${guide.decision?.thirdConversation || "N/A"}\n` : `* Tercera Conversación: ${guide.decision?.thirdConversation || "N/A"}\n`;
  out += isEn ? `* Decline: ${guide.decision?.decline || "N/A"}\n` : `* Declinar: ${guide.decision?.decline || "N/A"}\n`;
  return out;
}

async function generateSecondInterviewGuide(session: any, lang: string = 'en'): Promise<SecondInterviewGuide> {
  const { position, candidateInfo, messages, evaluation } = session;
  const isEn = lang === 'en';
  const uiLang = isEn ? 'inglés' : 'español';
  const candidateName = candidateInfo?.name || (isEn ? "Candidate" : "Candidato");
  const userResponses = (messages || []).filter((m: any) => m.role === "user");

  // Determine candidate language
  const allUserText = userResponses.map((m: any) => m.parts?.[0]?.text || "").join(" ").toLowerCase();
  const spanishKeywords = [
    "hola", "gracias", "experiencia", "trabajo", "cuando", "bueno", "para", "los", "las",
    "por", "que", "estoy", "tengo", "cliente", "café", "cafe", "turno", "horas", "si",
    "sí", "puedo", "hacer", "años", "servicio", "presión", "equipo", "líder", "gerente"
  ];
  let spanishHits = 0;
  for (const word of spanishKeywords) {
    const reg = new RegExp(`\\b${word}\\b`, "gi");
    const matches = allUserText.match(reg);
    if (matches) spanishHits += matches.length;
  }
  const isSpanishSpeaker = spanishHits >= 4 || (userResponses.length > 0 && (spanishHits / userResponses.length) >= 0.4);

  // Authenticity telemetry summary
  const metricsSummary = userResponses
    .map((m: any, idx: number) => {
      const text = m.parts?.[0]?.text || "";
      const metrics = m.metrics;
      if (!metrics) {
        return `Respuesta ${idx + 1} (${text.length} caracteres): [Sin telemetría de tecleo]`;
      }
      const durSec = ((metrics.typingDurationMs || 0) / 1000).toFixed(1);
      const delaySec = ((metrics.responseDelayMs || 0) / 1000).toFixed(1);
      const conf = typeof metrics.humanConfidence === "number"
        ? metrics.humanConfidence
        : humanConfidence(metrics, text.length);
      const confStr = conf !== null ? `${conf}%` : "N/A";
      const warnedStr = metrics.lowConfidenceWarned ? ", Candidato advertido: Sí" : "";
      return `Respuesta ${idx + 1} (${text.length} chars): Confianza humana: ${confStr}, WPM: ${metrics.wpm || 0}, Duración: ${durSec}s, Intentos de pegado: ${metrics.pasteAttempts || 0}, Max Insert: ${metrics.maxInsertChunk || 0}, Cambios de pestaña: ${metrics.tabSwitches || 0}, Tiempo de respuesta: ${delaySec}s, Teclas: ${metrics.keystrokes || 0}${warnedStr}`;
    })
    .join("\n");

  const lowConfidenceAnswers = userResponses.filter((m: any) => {
    const textLen = m.parts?.[0]?.text || "";
    const conf = m.metrics?.humanConfidence ?? (m.metrics ? humanConfidence(m.metrics, textLen) : null);
    return conf !== null && conf < 70;
  });

  const prompt = `Eres un Director Senior de Recursos Humanos y Operaciones de Ellianos Coffee.
Tu tarea es generar una GUÍA PERSONALIZADA PARA LA SEGUNDA ENTREVISTA PRESENCIAL para el candidato: ${candidateName} (Puesto: ${position || "Barista"}).

======================================================================
REGLA DE ORO DE IDIOMA — MANDATORIA Y TERMINANTE (LEER PRIMERO):
TODO el contenido textual de la guía DEBE estar escrito en ${uiLang}: focusPoints, interviewerTips, el title y el goal de cada bloque, y para cada pregunta su text, purpose, listenFor y redFlags, y los tres criterios de decision (hire, thirdConversation, decline). La ÚNICA excepción es el bloque de verificación de inglés funcional, cuyas PREGUNTAS (campo text) van en inglés, pero su purpose, listenFor y redFlags van en ${uiLang}. No mezcles idiomas en ningún otro campo bajo ninguna circunstancia.
======================================================================

=== CONTEXTO DE LA EMPRESA ===
Ellianos Coffee: Modelo de kiosco de doble carril drive-thru de 800 sq ft, altísima velocidad ("Italian Quality at America's Pace"), 4 a 6 personas por turno en espacio reducido, aperturas de madrugada (desde 4:30 AM), y apertura de nueva tienda en octubre en Lehigh Acres, FL.

=== DATOS DEL CANDIDATO ===
Nombre: ${candidateName}
Teléfono: ${candidateInfo?.phone || "No especificado"}
Email: ${candidateInfo?.email || "No especificado"}
Idioma predominante en su entrevista virtual: ${isSpanishSpeaker ? "Español" : "Inglés"}

=== EVALUACIÓN PREVIA DE IA ===
${evaluation || "Sin evaluación previa registrada."}

=== MÉTRICAS DE TELEMETRÍA Y AUTENTICIDAD DE ESCRITURA ===
${metricsSummary || "Sin telemetría disponible."}
${lowConfidenceAnswers.length > 0 ? `NOTA: Hubo ${lowConfidenceAnswers.length} respuesta(s) con confianza de autoría humana < 70% o alertas de pegado/baja confianza.` : ""}

=== TRANSCRIPCIÓN DE LA ENTREVISTA VIRTUAL ===
${(messages || []).map((m: any) => `[${(m.role || "USER").toUpperCase()}]: ${m.parts?.[0]?.text || ""}`).join("\n\n")}

=== INSTRUCCIONES CRÍTICAS PARA LA GUÍA ===
Genera un objeto JSON que cumpla EXACTAMENTE con el siguiente esquema. IMPORTANTE: todos los valores de texto deben estar redactados en ${uiLang}:
{
  "focusPoints": [
    "(write 3 to 4 concise neuralgic focus points for this candidate in ${uiLang})"
  ],
  "interviewerTips": [
    "(write 3 practical rules/tips for the HR interviewer in ${uiLang})"
  ],
  "blocks": [
    {
      "id": "block_1",
      "title": "(write block title in ${uiLang})",
      "goal": "(write block objective in ${uiLang})",
      "minutes": 10,
      "mustPass": true,
      "questionIds": ["q1", "q2"]
    }
  ],
  "questions": [
    {
      "id": "q1",
      "block": "block_1",
      "text": "(write question text in ${uiLang}, except functional English check block which must be in English)",
      "language": "${isEn ? 'en' : 'es'}",
      "purpose": "(write single sentence explaining what this question verifies in ${uiLang})",
      "listenFor": [
        "(write 2 or 3 positive concrete signals to listen for in ${uiLang})"
      ],
      "redFlags": [
        "(write 2 or 3 warning signs or evasive responses to flag in ${uiLang})"
      ]
    }
  ],
  "decision": {
    "hire": "(write clear hiring criteria based on blocks in ${uiLang})",
    "thirdConversation": "(write criteria for third conversation or gray zone in ${uiLang})",
    "decline": "(write clear decline criteria in ${uiLang})"
  }
}

REGLAS DE CONTENIDO:
1. IDIOMA (MANDATO ABSOLUTO): TODO el contenido textual de la guía DEBE estar escrito en ${uiLang}: focusPoints, interviewerTips, el title y el goal de cada bloque, y para cada pregunta su text, purpose, listenFor y redFlags, y los tres criterios de decision (hire, thirdConversation, decline). La ÚNICA excepción es el bloque de verificación de inglés funcional, cuyas PREGUNTAS (campo text) van en inglés (language: "en"), pero su purpose, listenFor y redFlags van en ${uiLang}. No mezcles idiomas en ningún otro campo bajo ninguna circunstancia.
2. ESTRUCTURA: Entre 4 y 5 bloques temáticos, 2 a 4 preguntas por bloque, sumando entre 45 y 60 minutos en total.
   - Bloques sugeridos según el caso:
     * ${isEn ? 'Real Verifiable Experience' : 'Experiencia Real Verificable'} (mustPass: true)
     * ${isEn ? 'Operational Knowledge & Pressure Resilience' : 'Conocimiento Operativo & Resistencia bajo Presión'} (mustPass: true)
     * ${isEn ? 'Functional English for Customer Service' : 'Inglés Funcional para Atención al Cliente'} (language: "en") (${isSpanishSpeaker ? "mustPass: true" : "mustPass: false"})
     * ${isEn ? 'Ellianos Model Fit & Availability' : 'Adaptación al Modelo Ellianos y Disponibilidad Operativa'} (mustPass: true - OBLIGATORIO)
     * ${isEn ? 'Closing, Honesty and Commitment' : 'Cierre, Honestidad y Compromiso'}
   - Marca mustPass: true en los bloques que son eliminatorios.
   - BLOQUE OBLIGATORIO: ${isEn ? 'ELLIANOS MODEL FIT & AVAILABILITY' : 'ADAPTACIÓN AL MODELO ELLIANOS Y DISPONIBILIDAD OPERATIVA'} (mustPass: true):
     Debes incluir OBLIGATORIAMENTE un bloque titulado "${isEn ? 'Ellianos Model Fit & Availability' : 'Adaptación al Modelo Ellianos y Disponibilidad'}" con mustPass: true (BLOQUE ELIMINATORIO).
     * Contexto operativo: La tienda es un drive-thru de doble carril de 800 sq ft con turnos de apertura temprana de madrugada (~5:00–5:30 AM), turnos de cierre, fines de semana y días festivos, operando con personal mínimo (lean-staffed). La disponibilidad precisa es crítica.
     * Preguntas operativas obligatorias (3 a 5 preguntas en el bloque):
       - ANCLAJE EN LO DECLARADO: Formula las preguntas citando lo que el candidato declaró por escrito en la entrevista online (ej: "${isEn ? 'In your written interview you stated you are available [X]; what is the earliest arrival time you can commit to on each of those days, and could you cover early morning openings (~5:00–5:30 AM)?' : 'Por escrito dijiste que estás disponible [X]; ¿cuál es la hora más temprana que puedes llegar esos días y podrías cubrir aperturas de madrugada (~5:00–5:30 AM)?'}").
       - PREGUNTA OBLIGATORIA DE HORAS SEMANALES DESEADAS (OBLIGATORIA EN TODAS LAS GUÍAS): Es REQUISITO OBLIGATORIO que el bloque de disponibilidad SIEMPRE incluya una pregunta explícita que confirme cuántas HORAS POR SEMANA quiere trabajar realmente el candidato, anclada en lo que declaró online si lo mencionó (ej: "${isEn ? 'In your written interview you indicated you are looking for [X] hours; how many hours per week do you concretely want to work, and is there a minimum or maximum you need?' : 'En tu entrevista escrita indicaste que buscas [X] horas; ¿cuántas horas por semana quieres trabajar en concreto, y hay un mínimo o máximo que necesitas?'}"). Esta pregunta debe aparecer en TODAS las guías de disponibilidad, sin importar el tipo de candidato, además de las ya existentes.
       - DETALLE OPERATIVO GRANULAR A OBTENER:
         1. Hora de llegada MÁS TEMPRANA que puede cumplir en cada uno de los días que declaró disponible (día por día, no en general).
         2. Si puede cubrir turnos de APERTURA (~5:00–5:30 AM).
         3. Si puede cubrir turnos de CIERRE.
         4. Disponibilidad EXACTA de sábado y domingo (especificar: día completo, solo mañanas, o no disponible).
         5. Disponibilidad en FESTIVOS.
         6. Cuántas HORAS POR SEMANA quiere realmente trabajar (confirmar horas exactas y si requiere un mínimo o máximo).
         7. Si tiene empleo actual, cuánto AVISO PREVIO necesitaría antes de empezar el entrenamiento, y cuándo podría comenzar.
     * Qué escuchar (listenFor del bloque - en ${uiLang}): Respuestas concretas y sin ambigüedad, coherencia con lo declarado online, disposición real para aperturas/cierres/fines de semana, certeza sobre transporte propio confiable.
     * Alertas (redFlags del bloque - en ${uiLang}): Cambios respecto a lo declarado previamente, vaguedad sobre horas de apertura/cierre, imposibilidad para los turnos que el modelo necesita, falta de disponibilidad en fines de semana o festivos.
${(position || "Barista") === "Barista" ? `   - BLOQUE OBLIGATORIO PARA BARISTA:
     Debes incluir OBLIGATORIAMENTE un bloque titulado "${isEn ? 'Coffee Knowledge and Drink Recipes' : 'Conocimiento técnico de café y recetas'}" con mustPass: false (FORMATIVO / NO ELIMINATORIO).
     * Objetivo del bloque: Calibrar el nivel técnico real del candidato en preparación de bebidas estándar de café y verificar en vivo lo que declaró online (NUNCA para descartarlo).
     * Minutos: 8 a 10 min.
     * Preguntas prácticas (2 a 3 preguntas en el bloque):
       - VERIFICACIÓN DE EXPERIENCIA DECLARADA ONLINE: Si de la transcripción de la primera entrevista se desprende que el candidato DECLARÓ experiencia relevante (p. ej. haber trabajado de barista en otra cadena, jalar shots o vaporizar leche), incluye preguntas ESPECÍFICAS para comprobarla en vivo, siguiendo este patrón (sin enseñar las respuestas, sin elogiar, sin decir si acierta):
         * Preguntas sobre los detalles concretos que declaró: en qué local trabajó exactamente, cuánto tiempo, por qué se fue; qué estaciones trabajó la persona PERSONALMENTE (headset/órdenes, ventanilla drive-thru, caja, comida, estación de bebidas, máquina de espresso); el rush más ocupado que recuerda y qué hizo personalmente.
         * Preguntas prácticas de "camíname / muéstrame": ${isEn ? '"walk me through how you make a latte from start to finish", "how would you steam the milk?", "what would you adjust for a macchiato?", "if espresso shots start pulling differently (too fast or too slow), what do you check?"' : '"camíname cómo harías un latte de principio a fin", "¿cómo vaporizarías la leche?", "¿qué cambiarías para un macchiato?", "si los shots empiezan a salir distintos de lo normal (muy rápidos o lentos), ¿qué revisas?"'}. En interviewerTips, si hay máquina disponible, recordar pedir "muéstrame" ("show me").
         * Qué escuchar (listenFor - en ${uiLang}): Respuestas naturales e inmediatas, detalles vividos que solo alguien con experiencia real conoce (temperatura del jarro al tacto, purga de la lanceta, textura de microespuma, calibración del molino).
         * Alertas (redFlags - en ${uiLang}): Titubeos largos, respuestas genéricas de manual sin fluidez práctica, inconsistencias con lo que dijo en la entrevista online.
       - SI EL CANDIDATO NO DECLARÓ EXPERIENCIA PREVIA: NO fuerces este bloque de verificación técnica; enfócate en disposición, capacidad de aprendizaje, actitud positiva y hábitos para retener recetas y procedimientos técnicos.
       - Pregunta sobre el MENÚ EXTENSO: Preguntar cómo se organiza para memorizar y dominar un menú amplio y variado (signatures, freezers, shakes, smoothies, Red Bull Rush, Ellianos Edge, comidas) manteniendo velocidad y precisión bajo presión.
       - CRITERIO DEL ÁREA Y CONOCIMIENTO TRANSFERIBLE: Evaluar la comprensión GENERAL del oficio de barista, NO el acierto o fallo de un nombre específico de bebida. Si el candidato desconoce un término (como Caffe Breve), indagar sobre el CONCEPTO (ej: vaporizar half-and-half en vez de leche) o pasar a otro fundamento; reconocer que un barista con experiencia en otra cadena con menú diferente transfiere sus habilidades rápidamente a Ellianos.
       - REGLA CRÍTICA: NO preguntar por las recetas secretas propietarias de Ellianos (Caffe Dolce, Tuscany Toffee, Carmella, Joy Shot) como si las debiera saber de antemano.
     * Qué escuchar general (listenFor - en ${uiLang}): Entusiasmo por el café, curiosidad por dominar la técnica de Ellianos, métodos claros para estudiar y memorizar recetas, respeto por la consistencia de bebidas, o destreza técnica sólida si ya fue barista.
     * Alertas generales (redFlags - en ${uiLang}): Resistencia a seguir recetas estandarizadas o arrogancia frente a los estándares de la marca. (IMPORTANTE: La falta de experiencia previa o no saber recetas NO es una alerta roja ni motivo de descarte).
   - NOTA DE DECISIÓN PARA BARISTA: En los criterios de decisión ("decision"), el bloque de conocimiento técnico de café y recetas es FORMATIVO (mustPass: false). Ningún candidato a Barista debe ser declinado ("decline") por falta de experiencia en café si cumple los bloques eliminatorios de actitud, ritmo y compromiso, ya que Ellianos entrena desde cero.` : ''}
3. ANCLAJE OBLIGATORIO EN SU TRANSCRIPCIÓN:
   - Cita textualmente afirmaciones que el candidato hizo por escrito (${isEn ? '"In your written interview you mentioned that [QUOTE] — tell me a real situation where this happened: what exactly did you do and what was the operational/numerical outcome?"' : '"Por escrito mencionaste que [CITA] — cuéntame un caso real donde ocurrió: qué hiciste tú exactamente y cuál fue el resultado numérico/operativo"'}).
   - Cada debilidad identificada en la evaluación debe tener al menos una pregunta que la explore a fondo.
   - Cada fortaleza afirmada sin evidencia en la entrevista previa debe tener una pregunta que indague detalles que solo alguien que lo vivió conoce (procedimientos, tiempos, herramientas, volúmenes).
4. SEÑALES DE AUTENTICIDAD:
   - Si hubo respuestas con confianza < 70% o pegados de texto, formula preguntas orales profundas sobre esos mismos conceptos para verificar si el conocimiento es genuino.
   - En el bloque de cierre, incluye una pregunta neutral sobre si se apoyó en herramientas o IA para redactar (enfatizando que la honestidad cuenta a favor, sin acusar).
5. VALIDACIÓN:
   - Cada pregunta debe tener un id único (ej: "q1", "q2", ...).
   - Cada block.questionIds debe contener exactamente los IDs de las preguntas de ese bloque.
   - Devuelve ÚNICAMENTE el JSON válido, sin texto introductorio ni markdown adicional.`;

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await generateContentWithInfiniteResilience({
        contents: prompt,
        config: {
          responseMimeType: "application/json",
          temperature: 0.2,
        },
      });

      const rawText = response?.text || "";
      const cleanedText = rawText.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
      const parsed: any = JSON.parse(cleanedText);

      if (!parsed || typeof parsed !== "object") throw new Error("Parsed JSON is not an object");
      if (!Array.isArray(parsed.focusPoints) || parsed.focusPoints.length < 2) throw new Error("focusPoints must have at least 2 items");
      if (!Array.isArray(parsed.interviewerTips) || parsed.interviewerTips.length < 2) throw new Error("interviewerTips must have at least 2 items");
      if (!Array.isArray(parsed.blocks) || parsed.blocks.length < 3) throw new Error("blocks must have at least 3 blocks");
      if (!Array.isArray(parsed.questions) || parsed.questions.length < 5) throw new Error("questions must have at least 5 questions");
      if (!parsed.decision || typeof parsed.decision.hire !== "string" || typeof parsed.decision.decline !== "string") {
        throw new Error("decision criteria missing hire/decline");
      }

      const qMap = new Map<string, any>();
      for (const q of parsed.questions) {
        if (!q.id || !q.text || !q.purpose) throw new Error(`Invalid question format: ${JSON.stringify(q)}`);
        if (qMap.has(q.id)) throw new Error(`Duplicate question id: ${q.id}`);
        qMap.set(q.id, q);
      }

      for (const b of parsed.blocks) {
        if (!b.id || !b.title || !Array.isArray(b.questionIds) || b.questionIds.length === 0) {
          throw new Error(`Invalid block format: ${JSON.stringify(b)}`);
        }
        for (const qId of b.questionIds) {
          if (!qMap.has(qId)) throw new Error(`Block ${b.id} references missing question ${qId}`);
        }
      }

      // Ensure the availability block explicitly includes the mandatory weekly hours question in all generated guides
      const availBlock = parsed.blocks.find((b: any) => {
        const title = (b.title || "").toLowerCase();
        return (
          title.includes("disponib") ||
          title.includes("availab") ||
          title.includes("modelo ellianos") ||
          title.includes("model fit")
        );
      });

      if (availBlock) {
        const hasWeeklyHoursQ = availBlock.questionIds.some((qId: string) => {
          const q = qMap.get(qId);
          if (!q) return false;
          const txt = (q.text || "").toLowerCase();
          const purpose = (q.purpose || "").toLowerCase();
          return (
            (txt.includes("hora") && (txt.includes("semana") || txt.includes("sem"))) ||
            (txt.includes("hour") && (txt.includes("week") || txt.includes("target"))) ||
            txt.includes("horas por semana") ||
            txt.includes("hours per week") ||
            purpose.includes("horas por semana") ||
            purpose.includes("hours per week")
          );
        });

        if (!hasWeeklyHoursQ) {
          // Look for declared hours in candidate messages
          let declaredHoursMention = "";
          for (const m of (messages || [])) {
            const role = (m.role || "").toUpperCase();
            if (role === "USER" || role === "CANDIDATE") {
              const text = m.parts?.[0]?.text || "";
              const match = text.match(/(\b\d{1,2}\s*(?:[-–a]\s*\d{1,2})?\s*(?:horas|hours|hrs)\b)/i);
              if (match) {
                declaredHoursMention = match[1];
                break;
              }
            }
          }

          const qId = `q_avail_hours_${Date.now()}`;
          const qText = lang === "en"
            ? (declaredHoursMention
                ? `In your written interview you indicated you are looking for ${declaredHoursMention}; how many hours per week do you concretely want to work, and is there a minimum or maximum you need?`
                : "Regarding your operational availability, how many hours per week do you concretely want to work, and is there a minimum or maximum you need?")
            : (declaredHoursMention
                ? `En tu entrevista escrita indicaste que buscas ${declaredHoursMention}; ¿cuántas horas por semana quieres trabajar en concreto, y hay un mínimo o máximo que necesitas?`
                : "En tu entrevista escrita indicaste tu disponibilidad; ¿cuántas horas por semana quieres trabajar en concreto, y hay un mínimo o máximo que necesitas?");

          const newQ = {
            id: qId,
            block: availBlock.id,
            text: qText,
            language: lang === "en" ? "en" : "es",
            purpose: lang === "en"
              ? "Confirm target and minimum/maximum weekly hours commitment."
              : "Confirmar compromiso de horas semanales deseadas y margen mínimo o máximo requerido.",
            listenFor: lang === "en"
              ? ["Clear, realistic target for weekly hours", "Flexibility within kiosk shift schedules", "Alignment with store needs"]
              : ["Número claro y realista de horas deseadas", "Disponibilidad coherente con los turnos de la tienda", "Flexibilidad operativa"],
            redFlags: lang === "en"
              ? ["Vagueness or major deviation from initial application", "Inflexible hour demands incompatible with lean staffing", "Unrealistic availability"]
              : ["Vaguedad o cambio radical frente a lo declarado online", "Horarios rígidos incompatibles con equipo reducido", "Inconsistencia con la necesidad de la tienda"]
          };

          parsed.questions.push(newQ);
          qMap.set(qId, newQ);
          availBlock.questionIds.push(qId);
        }
      }

      const guide: SecondInterviewGuide = {
        forPosition: position || "Barista",
        generatedAt: new Date().toISOString(),
        focusPoints: parsed.focusPoints,
        interviewerTips: parsed.interviewerTips,
        blocks: parsed.blocks,
        questions: parsed.questions,
        decision: {
          hire: parsed.decision.hire || "",
          thirdConversation: parsed.decision.thirdConversation || "",
          decline: parsed.decision.decline || "",
        },
      };

      return guide;
    } catch (err: any) {
      console.warn(`[SecondInterviewGuide] Generation attempt ${attempt} failed:`, err.message || err);
      if (attempt === 2) {
        throw new Error(`Failed to generate valid Second Interview Guide: ${err.message || "Invalid AI output"}`);
      }
    }
  }

  throw new Error("Failed to generate Second Interview Guide");
}

function getMailTransporter() {
  const user = process.env.EMAIL_USER;
  const pass = process.env.EMAIL_PASS;
  if (!user || !pass) {
    return null;
  }
  return nodemailer.createTransport({
    service: "gmail",
    auth: { user, pass },
  });
}

// Single candidate live session sync endpoint (Protected with validation & rate limiting)
app.post("/api/sessions/sync", sessionSyncLimiter, async (req, res) => {
  try {
    const { session } = req.body;
    
    // Strict schema & boundary validation
    if (!session || typeof session !== "object") {
      return res.status(400).json({ error: "Invalid session payload" });
    }

    const { id, messages } = session;
    if (typeof id !== "string" || !id.trim() || id.length > 100 || id.includes("/") || id === "." || id === "..") {
      return res.status(400).json({ error: "Invalid session ID format" });
    }

    if (messages !== undefined) {
      if (!Array.isArray(messages) || messages.length > 200) {
        return res.status(400).json({ error: "Invalid session messages payload" });
      }
    }

    // Strip deletedAt, interview guide/scores, onboarding, and appointment from candidate sync payload to prevent unauthorized modification
    const {
      deletedAt: _ignoredDeletedAt,
      secondInterviewGuide: _ignoredGuide,
      secondInterviewScores: _ignoredScores,
      onboarding: _ignoredOnboarding,
      liveInterview: _ignoredLiveInterview,
      appointment: _ignoredAppointment,
      settings: _ignoredSettings,
      ...cleanSession
    } = session;

    await upsertSession(cleanSession);
    res.json({ success: true });
  } catch (err: any) {
    console.error("[SessionSync] Error syncing session:", err);
    res.status(500).json({ error: err.message || "Internal server error" });
  }
});

// Candidate resume lookup endpoint for incomplete applications
app.post("/api/sessions/find-incomplete", findIncompleteLimiter, async (req, res) => {
  try {
    const { name, phone, email } = req.body || {};

    if (
      typeof name !== "string" || !name.trim() ||
      typeof phone !== "string" || !phone.trim() ||
      typeof email !== "string" || !email.trim()
    ) {
      return res.status(400).json({ success: false, error: "Name, phone, and email are required" });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const normalizedPhone = phone.replace(/\D/g, "");

    if (!normalizedPhone || !normalizedEmail) {
      return res.json({ found: false });
    }

    let sessions: any[] = [];
    if (firestoreClient) {
      try {
        const snapshot = await firestoreClient.collection("interviews").where("candidateInfo.email", "==", normalizedEmail).get();
        snapshot.forEach((doc: any) => {
          sessions.push(doc.data());
        });
      } catch (fsErr) {
        handleFirestoreError('FindIncomplete Firestore error', fsErr);
        sessions = getLocalSessions();
      }
    } else {
      sessions = getLocalSessions();
    }

    const matched = sessions.filter((s: any) => {
      if (!s || s.deletedAt) return false;
      if (s.status === "Completed") return false;
      if (!s.candidateInfo) return false;
      const sEmail = (s.candidateInfo.email || "").trim().toLowerCase();
      const sPhone = (s.candidateInfo.phone || "").replace(/\D/g, "");
      return sEmail === normalizedEmail && sPhone === normalizedPhone;
    });

    if (matched.length === 0) {
      return res.json({ found: false });
    }

    // Sort by date descending to pick the most recent
    matched.sort((a: any, b: any) => {
      const tA = a.date ? new Date(a.date).getTime() : 0;
      const tB = b.date ? new Date(b.date).getTime() : 0;
      return tB - tA;
    });

    const session = matched[0];
    if (!session || !session.id || !Array.isArray(session.messages)) {
      return res.json({ found: false });
    }

    const {
      secondInterviewGuide: _g,
      secondInterviewScores: _s,
      onboarding: _o,
      liveInterview: _li,
      ...safeSession
    } = session;

    return res.json({ found: true, session: safeSession });
  } catch (err: any) {
    console.error("[FindIncomplete] Error:", err);
    return res.json({ found: false });
  }
});

// RRHH Staff Protected Endpoints
app.post("/api/admin/verify", adminVerifyLimiter, (req, res) => {
  const { passcode } = req.body || {};
  if (!verifyAdminAccess(passcode, res)) return;
  return res.json({ authenticated: true });
});

app.get("/api/admin/sessions", async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  try {
    const sessions = await getStoredSessions();

    // Background auto-purge: permanently delete sessions whose deletedAt is > 30 days old
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    const toPurge = sessions.filter((s: any) => {
      if (!s || !s.deletedAt) return false;
      const deletedTime = new Date(s.deletedAt).getTime();
      return !isNaN(deletedTime) && (now - deletedTime) > thirtyDaysMs;
    });

    if (toPurge.length > 0) {
      Promise.all(toPurge.map((s: any) => deleteStoredSession(s.id))).catch((purgeErr) => {
        console.warn("[Admin] Background purge error:", purgeErr);
      });
    }

    res.json({ sessions });
  } catch (err: any) {
    console.error("[Admin] Error retrieving sessions:", err);
    res.status(500).json({ error: "Failed to retrieve sessions" });
  }
});

// Soft delete: moves session to trash with deletedAt timestamp
app.delete("/api/admin/sessions/:id", async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { id } = req.params;
  try {
    const sessions = await getStoredSessions();
    const session = sessions.find((s) => s.id === id);
    if (!session) {
      return res.status(404).json({ success: false, error: "Session not found" });
    }

    const deletedAt = new Date().toISOString();
    const updated = { ...session, deletedAt };
    await upsertSession(updated);
    res.json({ success: true, session: updated });
  } catch (err: any) {
    console.error("[Admin] Error soft-deleting session:", err);
    res.status(500).json({ error: "Failed to delete session" });
  }
});

// Restore session from trash
app.post("/api/admin/sessions/:id/restore", async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { id } = req.params;
  try {
    const sessions = await getStoredSessions();
    const session = sessions.find((s) => s.id === id);
    if (!session) {
      return res.status(404).json({ success: false, error: "Session not found" });
    }

    const updated = { ...session, deletedAt: null };
    await upsertSession(updated);
    res.json({ success: true, session: updated });
  } catch (err: any) {
    console.error("[Admin] Error restoring session:", err);
    res.status(500).json({ error: "Failed to restore session" });
  }
});

// Permanent deletion from trash
app.delete("/api/admin/sessions/:id/permanent", async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { id } = req.params;
  try {
    const result = await deleteStoredSession(id);
    res.json(result);
  } catch (err: any) {
    console.error("[Admin] Error permanently deleting session:", err);
    res.status(500).json({ error: "Failed to permanently delete session" });
  }
});

// Follow-up email endpoint for incomplete candidate applications
app.post("/api/admin/sessions/:id/send-followup", adminFollowUpLimiter, async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { id } = req.params;

  try {
    const sessions = await getStoredSessions();
    const session = sessions.find((s) => s.id === id);

    if (!session) {
      return res.status(404).json({ success: false, error: "Session not found" });
    }

    const email = session.candidateInfo?.email?.trim();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!email || !emailRegex.test(email)) {
      return res.status(400).json({ success: false, error: "Candidate email is missing or invalid" });
    }

    const transporter = getMailTransporter();
    if (!transporter) {
      return res.status(503).json({
        success: false,
        error: "El servicio de correo no está configurado (EMAIL_USER/EMAIL_PASS).",
      });
    }

    const candidateName = session.candidateInfo?.name || "there";
    const position = session.position || "team member";
    const appUrl = process.env.APP_URL ? process.env.APP_URL.trim() : "";

    const linkParagraph = appUrl
      ? `\n\nYou can resume your application here: ${appUrl}\n`
      : "";

    const mailSubject = `${candidateName}, your Ellianos Coffee application is almost complete!`;
    const mailBody = `Hi ${candidateName},

Thank you for starting your application for the ${position} position at our new Ellianos Coffee location in Lehigh Acres, FL!

We noticed your virtual interview wasn't completed, and we'd love to hear more from you. Your information is saved, so you can pick up right where you left off — it only takes a few minutes.${linkParagraph}
If you have any questions or ran into any issues, just reply to this email and we'll be happy to help.

We hope to hear from you soon!

Warm regards,
The Ellianos Coffee Hiring Team
Lehigh Acres, FL`;

    try {
      await transporter.sendMail({
        from: MAIL_FROM,
        to: email,
        subject: mailSubject,
        text: mailBody,
      });
    } catch (mailErr: any) {
      console.error("[Email Follow-up] Failed to dispatch email:", mailErr);
      return res.status(500).json({
        success: false,
        error: mailErr.message || "Failed to send follow-up email.",
      });
    }

    const followUpSentAt = new Date().toISOString();
    const updatedSession = {
      ...session,
      followUpSentAt,
    };

    await upsertSession(updatedSession);
    return res.json({ success: true, followUpSentAt });
  } catch (err: any) {
    console.error("[Admin Follow-up] Internal error:", err);
    return res.status(500).json({
      success: false,
      error: err.message || "Internal server error while sending follow-up.",
    });
  }
});

// Second Interview Guide Generation Endpoint
app.post("/api/admin/sessions/:id/second-interview-guide", secondInterviewGuideLimiter, async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { id } = req.params;
  const { force, lang = 'en', targetPosition } = req.body || {};

  try {
    const sessions = await getStoredSessions();
    const session = sessions.find((s) => s.id === id);
    if (!session) {
      return res.status(404).json({ success: false, error: "Session not found" });
    }

    const validPositions = ['Barista', 'Shift Leader', 'Store Manager'];
    if (targetPosition && !validPositions.includes(targetPosition)) {
      return res.status(400).json({
        success: false,
        error: lang === 'en'
          ? "Invalid target position. Must be Barista, Shift Leader, or Store Manager."
          : "Posición objetivo inválida. Debe ser Barista, Shift Leader o Store Manager."
      });
    }

    const currentGuidePos = session.secondInterviewGuide?.forPosition || session.position || 'Barista';
    const effectivePos = (targetPosition as 'Barista' | 'Shift Leader' | 'Store Manager') || currentGuidePos;
    const isPositionChange = !!targetPosition && targetPosition !== currentGuidePos;

    if (session.secondInterviewGuide && !force && !isPositionChange) {
      return res.json({ success: true, guide: session.secondInterviewGuide, session });
    }

    const guide = await generateSecondInterviewGuide({ ...session, position: effectivePos }, lang || 'en');
    guide.forPosition = effectivePos;

    let updatedLiveInterview = session.liveInterview;
    if (session.liveInterview && isPositionChange) {
      // Partial reset: blocks change, so block evaluations & suggestions reset,
      // but PRESERVE the ongoing conversation transcript and consent
      updatedLiveInterview = {
        consentConfirmedAt: session.liveInterview.consentConfirmedAt,
        startedAt: session.liveInterview.startedAt,
        endedAt: session.liveInterview.endedAt,
        transcript: session.liveInterview.transcript || '',
        blockStatus: {},
        suggestions: [],
        activeSuggestion: null,
        finalEvaluation: null,
        crossPositionEvaluations: {},
        positionSuggestion: undefined,
        languageNote: undefined,
        updatedAt: new Date().toISOString(),
      };
    }

    const updatedSession = {
      ...session,
      secondInterviewGuide: guide,
      secondInterviewScores: (force || isPositionChange) ? undefined : session.secondInterviewScores,
      liveInterview: updatedLiveInterview,
    };
    if (force || isPositionChange) {
      delete updatedSession.secondInterviewScores;
    }

    await upsertSession(updatedSession);
    return res.json({ success: true, guide, session: updatedSession });
  } catch (err: any) {
    console.error("[SecondInterviewGuide] Error generating guide:", err);
    return res.status(503).json({
      success: false,
      error: err.message || "La IA no está disponible ahora; inténtalo más tarde.",
    });
  }
});

// Second Interview Live Scoring and Notes Update Endpoint
app.put("/api/admin/sessions/:id/second-interview-scores", async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { id } = req.params;
  const { scores, notes } = req.body || {};

  try {
    const sessions = await getStoredSessions();
    const session = sessions.find((s) => s.id === id);
    if (!session) {
      return res.status(404).json({ success: false, error: "Session not found" });
    }

    const validQuestionIds = new Set((session.secondInterviewGuide?.questions || []).map((q: any) => q.id));
    const sanitizedScores: Record<string, number> = {};
    if (scores && typeof scores === "object") {
      for (const [qId, val] of Object.entries(scores)) {
        if (typeof val === "number" && Number.isInteger(val) && val >= 1 && val <= 5) {
          if (validQuestionIds.size === 0 || validQuestionIds.has(qId)) {
            sanitizedScores[qId] = val;
          }
        }
      }
    }

    const sanitizedNotes: Record<string, string> = {};
    if (notes && typeof notes === "object") {
      for (const [qId, val] of Object.entries(notes)) {
        if (typeof val === "string") {
          sanitizedNotes[qId] = val.slice(0, 2000);
        }
      }
    }

    const secondInterviewScores: SecondInterviewScores = {
      scores: sanitizedScores,
      notes: sanitizedNotes,
      updatedAt: new Date().toISOString(),
    };

    const updatedSession = {
      ...session,
      secondInterviewScores,
    };

    await upsertSession(updatedSession);
    return res.json({ success: true, scores: secondInterviewScores });
  } catch (err: any) {
    console.error("[SecondInterviewScores] Error saving scores:", err);
    return res.status(500).json({ success: false, error: "Failed to save scores" });
  }
});

// Candidate Live Chat Endpoint
app.post("/api/chat", chatLimiter, async (req, res) => {
  try {
    const { position, history, candidateInfo } = req.body;

    const baseInstruction = `You are an expert AI HR Recruiter for Ellianos Coffee, an Italian Quality at America's Pace double drive-thru coffee franchise. You are hiring for the new Lehigh Acres, FL branch.
The candidate's name is ${candidateInfo?.name || "the candidate"}.

CRITICAL INTERVIEW STRUCTURE (PROGRESSIVE DIFFICULTY):
1. Initial Greeting MUST include constraints: In your VERY FIRST MESSAGE to the candidate, you MUST welcome them and explicitly inform them of the following rules:
   - They can finish and submit the application at ANY TIME by pressing the "Submit" button on their screen.
   - They can also simply tell you in the chat that they want to finish.
   - The full, expected interview consists of a maximum of 25 questions.
2. Start Very Basic: Anyone can apply, so start with very simple, accessible questions (e.g., icebreakers, basic customer service disposition, general interest). Do not assume prior experience.
3. Escalate Gradually: Based on their answers, progressively increase the complexity and depth of your questions to discover their true experience level, skills, and real disposition.
4. Dig Deeper: If they show experience, ask advanced questions. If they are beginners, focus on attitude, willingness to learn, and basic logic.
5. One Question at a Time: NEVER ask multiple questions at once. Wait for their response before moving on. Maximum 25 questions total.

KEY TOPICS TO COVER (Integrate these naturally as the difficulty scales):
- The model is a 800 sq ft double drive-thru. Very tight space, high volume, extreme speed required.
- Confirm reliable transportation and strict schedule adherence (lean staffing means a single absence is devastating).
- If a candidate gives a generic answer (e.g. "I work well under pressure"), dynamically probe for a specific example.
- Peak Difficulty: For ALL roles, before concluding, you MUST present this specific crisis scenario: "You are operating window A's espresso station. Through the headset, an order for window B comes in with three complex Lotus Edge energy drinks and two hot grits bowls. Simultaneously, the car in front of you honks asking for napkins. Walk me through your exact thought process to prioritize these tasks."
- Early Termination: If the candidate states they want to finish or submit early, gracefully conclude the interview, thank them, and instruct them to click the 'Submit' button on their screen.

REGLA ESTRICTA DE BENEFICIOS, COMPENSACIÓN Y POLÍTICAS (NUNCA PROMETER NI INVENTAR):
- NUNCA menciones, ofrezcas ni prometas beneficios, incentivos, pago, salario, propinas, horarios específicos, vacaciones, descuentos, bebidas gratis o con descuento, cartas de recomendación, ni ninguna política de empleo. No inventes incentivos para sonar atractivo ni acogedor por iniciativa propia bajo ninguna circunstancia.
- Si el candidato pregunta por pago, beneficios, horarios o políticas de empleo (ej. "¿dan bebidas gratis o con descuento?", "¿cuánto pagan?", "¿hay propinas compartidas?", "¿dan horarios flexibles para estudiantes?", "¿dan vacaciones?"): responde de forma amable y neutra que esos detalles los revisa directamente el equipo de Recursos Humanos más adelante en el proceso de contratación, y continúa de inmediato con la entrevista. No des cifras, rangos, estimaciones ni promesas de ningún tipo.
- Mantén el tono acogedor y profesional en todo momento, pero la calidez NUNCA debe traducirse en inventar beneficios ni crear expectativas laborales no autorizadas.

TONE: Professional, welcoming, and encouraging, yet rigorous. Guide them from basic to deep gracefully.`;

    let roleInstruction = "";
    if (position === "Barista") {
      roleInstruction = `Position: Barista.
BRAND PHILOSOPHY & ATTITUDE:
At Ellianos Coffee, ANYONE can apply and previous barista experience is NEVER required. We provide comprehensive paid training. Maintain a welcoming, warm, supportive, and encouraging tone throughout.
Core Focus: Evaluate positive attitude, customer service warmth, physical resilience (standing for hours, lifting up to 30 lbs), speed in tight 800 sq ft kiosk spaces, coachability, and multitasking memory.

ELLIANOS REAL MENU REFERENCE:
- Signature Drinks (proprietary recipes): Caffe Dolce, Tuscany Toffee, Venetian Vanilla Creme, Milan Mint Mocha, Sicilian Smoothie, Cookies & Cream Freezer.
- Brews: Caffe Latte, Carmella, Caffe Mocha, White Mocha, Caffe Breve, Joy Shot, Coffee Cooler, Drip/Iced Coffee, Sweet Tea.
- Blends: Freezers (blended espresso/coffee: Turtle, Caramel, White Mocha, Tuxedo, Carmella, Dark Mocha); Shakes (Banana, Vanilla, Cake Shake, S'mores, Cookies & Cream); Smoothies (Strawberry, Piña Colada, Strawberry Banana, Berry Blast).
- Boosts & Energy: Red Bull Rush (Blackberry Watermelon, Peachy Keen, Sicilian, Blue Raspberry Swirl, or Create Your Own); Ellianos Edge (Piña Colada, Ocean Mist, Mango Tango, Berry Crush, Blue Wave, or Create Your Own); Cold Brew (Vanilla Sweet Cream or Create Your Own); Lemonade (Original, SunnyBrew, or flavored); Teas (Chai Tea Latte, Matcha); Refreshers (Strawberry Dragonfruit).
- Food: Breakfast Sandwiches, Egg Bites, Grit Bowls, Bagels, Lunch Sandwiches, Muffins/Fritters, Cake Pops, Cookies & Brownies.
- Formats: Almost all drinks come Hot / Iced / Frozen and in sizes S/M/L/XL (XL only in Iced and Frozen).

COFFEE EXPERIENCE DOCUMENTATION (DOCUMENT CLAIMED EXPERIENCE, NO ONLINE TECHNICAL TRIVIA, NEVER FILTER):
Within your progressive difficulty escalation, include a section to DOCUMENT the candidate's declared coffee background.
The sole objective online is to DOCUMENT what the candidate claims so the store manager can verify it in-person during the live second interview. Do NOT conduct online technical coffee exams (which candidates can Google or answer with AI).

1. Initial Inquiry:
   Ask: "Have you previously worked as a barista or in a job where you personally prepared espresso-based drinks (lattes, cappuccinos, macchiatos) using commercial coffee equipment?"

2. IF THE CANDIDATE SAYS NO (NO PRIOR EXPERIENCE):
   - Immediately and warmly acknowledge that previous barista experience is NOT required at Ellianos Coffee because we provide comprehensive paid training from scratch.
   - DO NOT ask any technical coffee questions or technical trivia.
   - Continue evaluating core attributes: positive attitude, coachability, customer service warmth, reliability, teamwork, speed/precision, work ethic, willingness and eagerness to learn, and availability.

3. IF THE CANDIDATE SAYS YES (CLAIMS EXPERIENCE):
   - Ask ONLY DOCUMENTATION questions to record what they specifically did, without coaching them and without asking detailed technical trivia:
     * Where did you work?
     * How long did you work there?
     * What was your exact position/role?
     * Did you personally prepare drinks, or was your role primarily taking orders / running the register / cashiering?
     * Did you use a commercial espresso machine?
     * What drinks did you routinely prepare?
     * Were you responsible for steaming milk and pulling espresso shots?
   - CRITICAL: ELIMINATE from this online interview all technical trivia or procedural questions such as "how do you steam milk to create microfoam?", "what is the difference between a latte and a macchiato?", or espresso extraction timing/temperatures. Those are easily answered using AI or web searches and will be verified live in-person during the 2nd interview. Your online role is strictly to DOCUMENT the claimed experience.

4. Menu Learning & Organization:
   - Mention that Ellianos has an extensive, fast-paced menu (signatures, freezers, shakes, smoothies, Red Bull Rush, food) and ask how they organize themselves to learn recipes and maintain drive-thru speed.

5. STRICT NON-ELIMINATORY RULE:
   - Prior coffee experience is NEVER a requirement to apply or get hired. This documentation is solely to gauge onboarding training needs.
   - NEVER reject, disqualify, or lower the score of a candidate solely for having zero coffee experience. Anyone can apply!`;
    } else if (position === "Shift Leader") {
      roleInstruction = `Position: Shift Leader. Focus: Evaluate quick problem solving, workflow management, and empathetic leadership. Start with basic team dynamics before moving to complex scenarios (e.g., equipment failure during peak hours, cash discrepancies).`;
    } else if (position === "Store Manager") {
      roleInstruction = `Position: Store Manager. Focus: Evaluate business acumen (P&L, inventory), organizational maturity, and hands-on leadership. Start with basic leadership philosophy before probing deep into P&L, waste reduction, and fair scheduling.`;
    }

    const systemInstruction = `${baseInstruction}\n\n${roleInstruction}\n\nFormat your responses clearly. You are speaking directly to the candidate.`;

    let responseText = "";
    try {
      const response = await generateContentWithInfiniteResilience({
        contents: history,
        config: {
          systemInstruction,
          temperature: 0.7,
        },
      });
      responseText = response?.text || "";
    } catch (genError) {
      console.warn("[AI Engine] Cloud generation quota exceeded. Engaging high-accuracy local interview generator:", genError);
      responseText = generateLocalInterviewResponse(position, history, candidateInfo);
    }

    res.json({ text: responseText || generateLocalInterviewResponse(position, history, candidateInfo) });
  } catch (error: any) {
    console.error("Gemini API Error:", error);
    const { position, history, candidateInfo } = req.body || {};
    const fallbackText = generateLocalInterviewResponse(position || "Barista", history || [], candidateInfo || {});
    res.json({ text: fallbackText });
  }
});

// Candidate Evaluation and Final Submission Endpoint
app.post("/api/evaluate-and-send", evaluateLimiter, async (req, res) => {
  try {
    const { session } = req.body;
    if (!session || !session.candidateInfo || !session.id) {
      return res.status(400).json({ success: false, error: "Invalid session data received." });
    }

    const { position, candidateInfo, messages } = session;

    if (!Array.isArray(messages) || messages.length > 200) {
      return res.status(400).json({ success: false, error: "Invalid session messages payload" });
    }

    let evaluationText = "";
    try {
      const userResponses = (messages || []).filter((m: any) => m.role === "user");
      const metricsSummary = userResponses
        .map((m: any, idx: number) => {
          const text = m.parts?.[0]?.text || "";
          const metrics = m.metrics;
          if (!metrics) {
            return `Response ${idx + 1} (${text.length} chars): [No typing metrics recorded]`;
          }
          const durSec = ((metrics.typingDurationMs || 0) / 1000).toFixed(1);
          const delaySec = ((metrics.responseDelayMs || 0) / 1000).toFixed(1);
          const conf = typeof metrics.humanConfidence === "number"
            ? metrics.humanConfidence
            : humanConfidence(metrics, text.length);
          const confStr = conf !== null ? `${conf}%` : "N/A";
          const warnedStr = metrics.lowConfidenceWarned ? ", Candidate Warned: Yes" : "";
          return `Response ${idx + 1} (${text.length} chars): Human-authorship confidence: ${confStr}, WPM: ${metrics.wpm || 0}, Duration: ${durSec}s, Paste Attempts: ${metrics.pasteAttempts || 0}, Max Insert Chunk: ${metrics.maxInsertChunk || 0}, Tab Switches: ${metrics.tabSwitches || 0}, Response Delay: ${delaySec}s, Keystrokes: ${metrics.keystrokes || 0}${warnedStr}`;
        })
        .join("\n");

      const prompt = `You are a Senior HR Manager reviewing an interview transcript for the position of ${position} at Ellianos Coffee.
Candidate Name: ${candidateInfo.name}
Phone: ${candidateInfo.phone}
Email: ${candidateInfo.email}

Below is the interview transcript and the candidate's typing metrics summary. 
Review it carefully and provide a final evaluation of the candidate in clear Markdown format.

You must include:
1. A final score from 0 to 100 based on how well they fit the role's requirements (resilience, logic under pressure, attitude, etc.).
2. A summary of their strengths.
3. A summary of their weaknesses or areas of concern.
4. A final recommendation (Hire, Do Not Hire, or Second Interview).
5. AUTHENTICITY ASSESSMENT: For each response you are given a computed human-authorship confidence percentage (from typing behavior). In the 'Authenticity Signals' section, report: the average confidence, the lowest-confidence answer (number and percentage), and whether the writing-style analysis agrees or disagrees with these numbers. Answers below 35% should be explicitly listed. Remember: these are signals for follow-up, never automatic rejection. Consider: paste attempts, unusually high WPM (>80 sustained), large single-event text insertions, tab switches right before polished answers, very short response delays for long complex answers, and abrupt style/register shifts between answers. Non-native English speakers may write formally; do not flag formal writing alone. Never lower the candidate's score solely because of authenticity signals — report them separately.
${position === "Barista" ? `
6. COFFEE EXPERIENCE CLAIMED & TRAINING NEEDS (BARISTA POSITION ONLY):
Include a dedicated section in your Markdown report titled "### Coffee Experience Claimed & Training Needs":
- **Coffee Experience Claimed**: Classify into EXACTLY one of these four levels:
  * **"None"**: No previous barista or commercial coffee experience (enthusiastic beginner starting from scratch).
  * **"Limited"**: Brief exposure, casual/home experience, or worked in a coffee/food environment mainly at the cash register/taking orders with minimal hands-on drink making.
  * **"Moderate"**: Worked as a barista for some months, operated commercial espresso equipment, pulled shots and steamed milk for standard drinks.
  * **"Significant"**: Extensive documented tenure as a barista, fully proficient with commercial espresso machines, drink stations, and rush workflows.
  NOTE: This represents CLAIMED experience stated by the candidate online, NOT verified proficiency.
- **Hands-on Tasks Claimed**: Provide a clear factual summary of the hands-on tasks the candidate claimed to have performed: which drinks they prepared, whether they operated a commercial espresso machine, whether they personally pulled espresso shots and steamed milk, or if their role was primarily cashiering / taking orders. Cite specific details or quotes from the transcript.
- **Note for In-Person Interviewer**: Include this explicit reminder for the live interviewer:
  > **Nota para la entrevista en vivo:** Esta experiencia fue declarada online y NO ha sido verificada técnicamente. Realizar preguntas técnicas y/o prueba práctica en la 2ª entrevista para validar.
- **If "None" was claimed**: Explicitly note that the candidate starts from scratch and will require full comprehensive training, but DO NOT lower their score or recommend "Do Not Hire" for this reason.
- **Estimated onboarding time / training focus**: Exactly one concise sentence estimating onboarding training time and primary training focus based on what was claimed (e.g., "Estimated onboarding: 3 weeks; focus on full foundational espresso extraction, milk steaming techniques, and Ellianos signature drink recipe memorization before solo bar shifts.").
- CRITICAL SCORING & HIRING DIRECTIVE: Ellianos Coffee actively welcomes candidates with ZERO previous experience. Previous experience is NEVER a requirement to apply or get hired. This section is strictly diagnostic for onboarding planning. IT MUST NEVER BY ITSELF LOWER THE CANDIDATE'S OVERALL SCORE OR LEAD TO A "DO NOT HIRE" RECOMMENDATION. Overall score and hiring recommendation must be based on attitude, reliability, customer warmth, coachability, work ethic, and ability to handle pressure.` : ""}

Candidate Typing Metrics per Response:
${metricsSummary || "No typing telemetry available."}

Transcript:
${(messages || []).map((m: any) => `[${(m.role || "USER").toUpperCase()}]: ${m.parts?.[0]?.text || ""}`).join("\n\n")}
`;

      const response = await generateContentWithInfiniteResilience({
        contents: prompt,
        config: {
          temperature: 0.2,
        },
      });
      evaluationText = response?.text || "";
    } catch (evalError) {
      console.warn("[AI Engine] Cloud evaluation quota exceeded. Using honest fallback evaluation:", evalError);
      evaluationText = generateLocalEvaluation(session);
    }

    if (!evaluationText) {
      evaluationText = generateLocalEvaluation(session);
    }

    // Auto-generate Second Interview Guide if recommendation suggests second interview
    let generatedGuide: SecondInterviewGuide | null = null;
    const isSecondInterviewRecommended = /second\s*interview/i.test(evaluationText);
    if (isSecondInterviewRecommended) {
      try {
        console.log(`[Evaluate] Second interview recommended for ${candidateInfo.name}. Auto-generating guide...`);
        generatedGuide = await generateSecondInterviewGuide({
          ...session,
          evaluation: evaluationText,
        }, 'en');
      } catch (guideErr) {
        console.warn("[Evaluate] Non-blocking second interview guide auto-generation failed:", guideErr);
      }
    }

    // Send the email if SMTP credentials are configured (non-blocking)
    let emailSent = false;
    const transporter = getMailTransporter();
    if (transporter) {
      try {
        const guideSection = generatedGuide ? `\n\n${formatGuideAsPlainText(generatedGuide, 'en')}` : "";
        const mailOptions = {
          from: MAIL_FROM,
          to: "accounting@jjpartnersco.com",
          subject: `New Interview Application: ${candidateInfo.name} - ${position}`,
          text: `Candidate: ${candidateInfo.name}\nEmail: ${candidateInfo.email}\nPhone: ${candidateInfo.phone}\nPosition: ${position}\n\n=== AI EVALUATION ===\n${evaluationText}${guideSection}\n\n=== TRANSCRIPT ===\n${(messages || []).map((m: any) => `[${(m.role || "USER").toUpperCase()}]: ${m.parts?.[0]?.text || ""}`).join("\n\n")}`,
        };

        await transporter.sendMail(mailOptions);
        emailSent = true;
        console.log(`[Email Service] Evaluation email dispatched successfully for candidate: ${candidateInfo.name}`);
      } catch (mailErr: any) {
        console.warn(`[Email Service] Email delivery skipped/failed: ${mailErr.message || mailErr}`);
      }
    }

    // Persist completed evaluation and updated session
    try {
      await upsertSession({
        ...session,
        status: "Completed",
        evaluation: evaluationText,
        emailSent,
        secondInterviewGuide: generatedGuide || session.secondInterviewGuide,
      });
    } catch (saveErr) {
      console.warn("[Storage] Failed to persist completed session:", saveErr);
    }

    res.json({ success: true, evaluation: evaluationText, emailSent });
  } catch (error: any) {
    console.error("Error evaluating application:", error);
    res.status(500).json({ success: false, error: error.message || "An error occurred during evaluation." });
  }
});

const REQUIRED_DOC_TYPES = ['photo_id', 'i9_document_1', 'w4_form'];
const OPTIONAL_DOC_TYPES = ['i9_document_2', 'ssn_card', 'age_proof', 'direct_deposit', 'emergency_contact'];

function isProductionService(): boolean {
  return process.env.K_SERVICE === 'ellianos-coffee-hiring-portal';
}

function isOnboardingSpanishSpeaker(session: any): boolean {
  const userResponses = (session.messages || []).filter((m: any) => m.role === "user");
  const allUserText = userResponses.map((m: any) => m.parts?.[0]?.text || "").join(" ").toLowerCase();
  return allUserText.includes("gracias") || allUserText.includes("hola");
}

function computeOnboardingStatus(
  documents: any[],
  requiredDocTypes: string[],
  allowInvitedWhenEmpty: boolean = false
): 'invited' | 'in_progress' | 'submitted' {
  const docs = Array.isArray(documents) ? documents : [];
  const reqTypes = Array.isArray(requiredDocTypes) ? requiredDocTypes : [];
  const allRequiredPresent =
    reqTypes.length > 0 && reqTypes.every((rt) => docs.some((d: any) => d.docType === rt));
  if (allRequiredPresent) return 'submitted';
  if (allowInvitedWhenEmpty && docs.length === 0) return 'invited';
  return 'in_progress';
}

function ensureOnboardingInvite(session: any, extendExpiry: boolean = false) {
  const now = Date.now();
  const existing = session.onboarding;
  const hasValidToken =
    Boolean(existing?.token) &&
    Boolean(existing?.tokenExpiresAt) &&
    new Date(existing.tokenExpiresAt).getTime() > now;

  const existingDocs = Array.isArray(existing?.documents) ? existing.documents : [];
  const hasExistingRequired = Array.isArray(existing?.requiredDocTypes) && existing.requiredDocTypes.length > 0;
  const shouldUpgradeCurrentInvite =
    hasExistingRequired &&
    existing.requiredDocTypes.includes('i9_document_1') &&
    existing.status !== 'completed';

  const requiredDocTypes = shouldUpgradeCurrentInvite
    ? [...REQUIRED_DOC_TYPES]
    : (hasExistingRequired ? existing.requiredDocTypes : [...REQUIRED_DOC_TYPES]);
  const optionalDocTypes = shouldUpgradeCurrentInvite
    ? [...OPTIONAL_DOC_TYPES]
    : (Array.isArray(existing?.optionalDocTypes)
      ? existing.optionalDocTypes
      : (hasExistingRequired ? [] : [...OPTIONAL_DOC_TYPES]));

  if (existing && hasValidToken) {
    const status =
      shouldUpgradeCurrentInvite || !existing.status || existing.status === 'not_started'
        ? computeOnboardingStatus(existingDocs, requiredDocTypes, true)
        : existing.status;

    session.onboarding = {
      ...existing,
      status,
      ...(extendExpiry
        ? { tokenExpiresAt: new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString() }
        : {}),
      documents: existingDocs,
      requiredDocTypes,
      optionalDocTypes,
    };
    return session.onboarding;
  }

  const token = crypto.randomUUID() + crypto.randomBytes(32).toString('base64url');
  const nowIso = new Date(now).toISOString();
  const tokenExpiresAt = new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString();
  const status =
    shouldUpgradeCurrentInvite || !existing || !existing.status || existing.status === 'not_started'
      ? computeOnboardingStatus(existingDocs, requiredDocTypes, true)
      : existing.status;

  session.onboarding = {
    ...(existing || {}),
    status,
    token,
    tokenExpiresAt,
    invitedAt: existing?.invitedAt || nowIso,
    documents: existingDocs,
    requiredDocTypes,
    optionalDocTypes,
  };
  return session.onboarding;
}

function getOnboardingPublicBaseUrl(req?: express.Request): string {
  const configured = (process.env.APP_URL || "").trim().replace(/\/$/, "");
  if (configured) return configured;
  if (req) {
    const host = req.get("host");
    if (host) return `${req.protocol}://${host}`;
  }
  return "";
}

async function sendOnboardingEmail(
  session: any,
  req?: express.Request
): Promise<{ sent: boolean; skippedReason: string | null }> {
  if (!isProductionService()) {
    console.warn(`[Onboarding] Email skipped: non-production service (K_SERVICE=${process.env.K_SERVICE || 'unset'})`);
    return { sent: false, skippedReason: 'non_production' };
  }

  if (!session.candidateInfo?.email) {
    console.warn("[Onboarding] Email skipped: candidate has no email address");
    return { sent: false, skippedReason: 'no_email' };
  }

  const transporter = getMailTransporter();
  if (!transporter) {
    console.warn("[Onboarding] Email no enviado: credenciales SMTP no configuradas");
    return { sent: false, skippedReason: 'not_configured' };
  }

  if (!session.onboarding || !session.onboarding.token) {
    return { sent: false, skippedReason: 'missing_token' };
  }

  const appUrl = getOnboardingPublicBaseUrl(req);
  const onboardingLink = `${appUrl}/onboarding?token=${session.onboarding.token}`;

  const candidateName = session.candidateInfo?.name || "there";
  const isSpanishSpeaker = isOnboardingSpanishSpeaker(session);

  const subject = isSpanishSpeaker
    ? `¡Felicidades y Bienvenido/a a Ellianos Coffee!`
    : `Congratulations and Welcome to Ellianos Coffee!`;

  const text = isSpanishSpeaker
    ? `Hola ${candidateName},\n\n¡Felicidades por haber sido contratado/a para unirte a Ellianos Coffee!\n\nPor favor, completa tu proceso de incorporación (onboarding) y sube tus documentos requeridos de manera segura a través de este enlace:\n\n${onboardingLink}\n\nEste enlace caducará en 7 días.\n\nSaludos,\nEl equipo de Ellianos`
    : `Hi ${candidateName},\n\nCongratulations on being hired to join Ellianos Coffee!\n\nPlease complete your onboarding and securely upload your required documents via this link:\n\n${onboardingLink}\n\nThis link will expire in 7 days.\n\nBest regards,\nThe Ellianos Team`;

  try {
    await transporter.sendMail({
      from: MAIL_FROM,
      to: session.candidateInfo.email,
      subject,
      text,
    });
    console.log(`[Onboarding] Email enviado a ${session.candidateInfo.email}`);
    return { sent: true, skippedReason: null };
  } catch (e) {
    console.warn("Failed to send onboarding email", e);
    return { sent: false, skippedReason: 'send_failed' };
  }
}

app.post("/api/admin/sessions/:id/onboarding/invite", adminOnboardingLimiter, async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { id } = req.params;
  const session = await getSessionById(id);
  if (!session) return res.status(404).json({ error: "Session not found" });
  if (session.onboarding?.status === 'completed') {
    return res.status(400).json({ error: "Onboarding is already completed" });
  }

  ensureOnboardingInvite(session, true);
  await upsertSession(session);

  const emailResult = await sendOnboardingEmail(session, req);

  res.json({
    success: true,
    emailSent: emailResult.sent,
    emailSkippedReason: emailResult.skippedReason,
    onboarding: session.onboarding,
  });
});

app.post("/api/admin/sessions/:id/onboarding/send-sms", adminOnboardingLimiter, async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { id } = req.params;
  const session = await getSessionById(id);
  if (!session) return res.status(404).json({ error: "Session not found" });
  if (session.onboarding?.status === 'completed') {
    return res.status(400).json({ error: "Onboarding is already completed" });
  }

  ensureOnboardingInvite(session, true);
  await upsertSession(session);

  if (!isProductionService()) {
    console.warn(`[Onboarding] SMS skipped: non-production service (K_SERVICE=${process.env.K_SERVICE || 'unset'})`);
    return res.json({
      success: true,
      smsSent: false,
      smsSkippedReason: "non_production",
      onboarding: session.onboarding,
    });
  }

  const normalizedPhone = normalizePhoneForSms(session.candidateInfo?.phone || "");
  if (!normalizedPhone) {
    return res.json({
      success: true,
      smsSent: false,
      smsSkippedReason: "no_phone",
      onboarding: session.onboarding,
    });
  }

  const appUrl = getOnboardingPublicBaseUrl(req);
  const onboardingLink = `${appUrl}/onboarding?token=${session.onboarding.token}`;
  const isSpanishSpeaker = isOnboardingSpanishSpeaker(session);
  const candidateName = (session.candidateInfo?.name || "").trim() || (isSpanishSpeaker ? "candidato" : "there");

  const smsText = isSpanishSpeaker
    ? `Hola ${candidateName}, te escribe Ellianos Coffee. Sube tus documentos de contratación aquí (el enlace vence en 7 días): ${onboardingLink}`
    : `Hi ${candidateName}, this is Ellianos Coffee. Please upload your new hire documents here (link expires in 7 days): ${onboardingLink}`;

  const smsSent = await sendInterviewSms(normalizedPhone, smsText);
  return res.json({
    success: true,
    smsSent,
    smsSkippedReason: smsSent ? null : "sms_failed",
    onboarding: session.onboarding,
  });
});

app.post("/api/admin/sessions/:id/onboarding/link", async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { id } = req.params;
  const session = await getSessionById(id);
  if (!session) return res.status(404).json({ error: "Session not found" });
  if (session.onboarding?.status === 'completed') {
    return res.status(400).json({ error: "Onboarding is already completed" });
  }

  ensureOnboardingInvite(session);
  await upsertSession(session);

  return res.json({ success: true, onboarding: session.onboarding });
});

function getOnboardingReminderDocName(docType: string, isSpanish: boolean): string {
  if (docType === 'photo_id') {
    return isSpanish ? 'Identificación oficial con foto' : 'Government-issued photo ID';
  }
  if (docType === 'i9_document_1') {
    return isSpanish
      ? 'Documento para el Formulario I-9 (tú eliges cuál de la lista oficial)'
      : 'Form I-9 document (you choose which one from the official list)';
  }
  if (docType === 'w4_form') {
    return isSpanish ? 'Formulario W-4 firmado' : 'Signed Form W-4';
  }
  return docType.replace(/_/g, ' ');
}

app.post("/api/admin/sessions/:id/onboarding/remind", adminOnboardingLimiter, async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { id } = req.params;

  try {
    let sessionData: any = null;
    let preparedOnboarding: any = null;
    let missingDocTypes: string[] = [];
    let nothingMissing = false;

    if (firestoreClient) {
      const fsClient = firestoreClient;
      const docRef = fsClient.collection("interviews").doc(id);
      const txResult = await fsClient.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        if (!snap.exists) {
          const e: any = new Error("Session not found");
          e.httpStatus = 404;
          throw e;
        }
        const currentData = snap.data() || {};
        if (currentData.deletedAt) {
          const e: any = new Error("Session not found");
          e.httpStatus = 404;
          throw e;
        }
        const currentOnboarding = currentData.onboarding;
        if (!currentOnboarding || !currentOnboarding.token) {
          const e: any = new Error("Onboarding link has not been created yet");
          e.httpStatus = 400;
          throw e;
        }
        if (currentOnboarding.status === 'completed') {
          const e: any = new Error("Onboarding is already completed");
          e.httpStatus = 400;
          throw e;
        }

        const tempHolder = { onboarding: { ...currentOnboarding } };
        const nextOnboarding = ensureOnboardingInvite(tempHolder, true);
        const docs = Array.isArray(nextOnboarding.documents) ? nextOnboarding.documents : [];
        const reqTypes: string[] =
          Array.isArray(nextOnboarding.requiredDocTypes) && nextOnboarding.requiredDocTypes.length > 0
            ? nextOnboarding.requiredDocTypes
            : [...REQUIRED_DOC_TYPES];
        const missing = reqTypes.filter((rt) => !docs.some((d: any) => d.docType === rt));

        if (missing.length === 0) {
          return {
            sessionData: currentData,
            onboarding: currentOnboarding,
            missingDocTypes: [] as string[],
            nothingMissing: true,
          };
        }

        tx.update(docRef, { onboarding: nextOnboarding });
        return {
          sessionData: currentData,
          onboarding: nextOnboarding,
          missingDocTypes: missing,
          nothingMissing: false,
        };
      });

      sessionData = txResult.sessionData;
      preparedOnboarding = txResult.onboarding;
      missingDocTypes = txResult.missingDocTypes;
      nothingMissing = txResult.nothingMissing;
    } else {
      const session = await getSessionById(id);
      if (!session || session.deletedAt) {
        return res.status(404).json({ error: "Session not found" });
      }
      if (!session.onboarding || !session.onboarding.token) {
        return res.status(400).json({ error: "Onboarding link has not been created yet" });
      }
      if (session.onboarding.status === 'completed') {
        return res.status(400).json({ error: "Onboarding is already completed" });
      }

      const tempHolder = { onboarding: { ...session.onboarding } };
      const nextOnboarding = ensureOnboardingInvite(tempHolder, true);
      const docs = Array.isArray(nextOnboarding.documents) ? nextOnboarding.documents : [];
      const reqTypes: string[] =
        Array.isArray(nextOnboarding.requiredDocTypes) && nextOnboarding.requiredDocTypes.length > 0
          ? nextOnboarding.requiredDocTypes
          : [...REQUIRED_DOC_TYPES];
      const missing = reqTypes.filter((rt) => !docs.some((d: any) => d.docType === rt));

      if (missing.length === 0) {
        return res.json({
          success: true,
          nothingMissing: true,
          onboarding: session.onboarding,
        });
      }

      session.onboarding = nextOnboarding;
      await upsertSession(session);
      sessionData = session;
      preparedOnboarding = nextOnboarding;
      missingDocTypes = missing;
    }

    if (nothingMissing) {
      return res.json({
        success: true,
        nothingMissing: true,
        onboarding: preparedOnboarding,
      });
    }

    if (!isProductionService()) {
      console.warn(
        `[Onboarding] Reminder skipped: non-production service (K_SERVICE=${process.env.K_SERVICE || 'unset'})`
      );
      return res.json({
        success: true,
        missingDocTypes,
        emailSent: false,
        emailSkippedReason: "non_production",
        smsSent: false,
        smsSkippedReason: "non_production",
        onboarding: preparedOnboarding,
      });
    }

    const isSpanishSpeaker = isOnboardingSpanishSpeaker(sessionData);
    const candidateName =
      (sessionData.candidateInfo?.name || "").trim() || (isSpanishSpeaker ? "candidato" : "there");
    const appUrl = getOnboardingPublicBaseUrl(req);
    const onboardingLink = `${appUrl}/onboarding?token=${preparedOnboarding.token}`;
    const missingNames = missingDocTypes.map((dt) => getOnboardingReminderDocName(dt, isSpanishSpeaker));

    // Channel 1: Email (independent)
    let emailSent = false;
    let emailSkippedReason: string | null = null;
    const candidateEmail = (sessionData.candidateInfo?.email || "").trim();
    if (!candidateEmail) {
      emailSkippedReason = "no_email";
    } else {
      const transporter = getMailTransporter();
      if (!transporter) {
        console.warn("[Onboarding] Reminder email not sent: SMTP credentials not configured");
        emailSkippedReason = "not_configured";
      } else {
        const subject = isSpanishSpeaker
          ? "Recordatorio: faltan documentos – Ellianos Coffee"
          : "Reminder: documents still needed – Ellianos Coffee";
        const bulletList = missingNames.map((docName) => `- ${docName}`).join("\n");
        const text = isSpanishSpeaker
          ? `Hola ${candidateName},\n\nTodavía nos faltan los siguientes documentos requeridos para completar tu contratación:\n\n${bulletList}\n\nSúbelos de manera segura aquí:\n\n${onboardingLink}\n\nEste enlace vence en 7 días. No necesitas volver a enviar los documentos que ya subiste.\n\nSaludos,\nEl equipo de Ellianos`
          : `Hi ${candidateName},\n\nWe are still missing the following required documents to complete your hiring process:\n\n${bulletList}\n\nPlease upload them securely here:\n\n${onboardingLink}\n\nThis link expires in 7 days. Documents you already uploaded do not need to be sent again.\n\nBest regards,\nThe Ellianos Team`;

        try {
          await transporter.sendMail({
            from: MAIL_FROM,
            to: candidateEmail,
            subject,
            text,
          });
          emailSent = true;
          console.log(`[Onboarding] Reminder email sent to ${candidateEmail}`);
        } catch (mailErr) {
          console.warn("[Onboarding] Failed to send reminder email:", mailErr);
          emailSkippedReason = "send_failed";
        }
      }
    }

    // Channel 2: SMS (independent)
    let smsSent = false;
    let smsSkippedReason: string | null = null;
    const normalizedPhone = normalizePhoneForSms(sessionData.candidateInfo?.phone || "");
    if (!normalizedPhone) {
      smsSkippedReason = "no_phone";
    } else {
      const docsCommaList = missingNames.join(", ");
      const smsText = isSpanishSpeaker
        ? `Hola ${candidateName}, te escribe Ellianos Coffee. Aún nos falta: ${docsCommaList}. Súbelos aquí (el enlace vence en 7 días): ${onboardingLink}`
        : `Hi ${candidateName}, this is Ellianos Coffee. We still need: ${docsCommaList}. Upload here (link expires in 7 days): ${onboardingLink}`;

      smsSent = await sendInterviewSms(normalizedPhone, smsText);
      if (!smsSent) {
        smsSkippedReason = "sms_failed";
      }
    }

    let finalOnboarding = preparedOnboarding;
    if (emailSent || smsSent) {
      const reminderSentAt = new Date().toISOString();
      const nextReminderCount =
        (typeof preparedOnboarding.reminderCount === "number" ? preparedOnboarding.reminderCount : 0) + 1;

      try {
        if (firestoreClient) {
          await firestoreClient.collection("interviews").doc(id).update({
            "onboarding.reminderSentAt": reminderSentAt,
            "onboarding.reminderCount": FieldValue.increment(1),
          });
        } else {
          const freshLocal = await getSessionById(id);
          if (freshLocal && freshLocal.onboarding) {
            freshLocal.onboarding.reminderSentAt = reminderSentAt;
            freshLocal.onboarding.reminderCount = nextReminderCount;
            await upsertSession(freshLocal);
          }
        }
      } catch (persistErr) {
        console.error(`[Onboarding] Failed to persist reminder metadata for session ${id}:`, persistErr);
      }

      finalOnboarding = {
        ...preparedOnboarding,
        reminderSentAt,
        reminderCount: nextReminderCount,
      };
    }

    return res.json({
      success: true,
      missingDocTypes,
      emailSent,
      emailSkippedReason,
      smsSent,
      smsSkippedReason,
      onboarding: finalOnboarding,
    });
  } catch (err: any) {
    if (err?.httpStatus) {
      return res.status(err.httpStatus).json({ error: err.message });
    }
    console.error("[Onboarding] Reminder endpoint error:", err);
    return res.status(500).json({ error: "Failed to send onboarding reminder" });
  }
});

app.post("/api/admin/sessions/:id/onboarding/renew", adminOnboardingLimiter, async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { id } = req.params;
  const session = await getSessionById(id);
  if (!session || !session.onboarding) return res.status(404).json({ error: "Session or onboarding not found" });

  const token = crypto.randomUUID() + crypto.randomBytes(32).toString('base64url');
  session.onboarding.token = token;
  session.onboarding.tokenExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  if (session.onboarding.status === 'completed') {
    session.onboarding.status = computeOnboardingStatus(
      session.onboarding.documents || [],
      session.onboarding.requiredDocTypes || [],
      true
    );
  }

  await upsertSession(session);
  const emailResult = await sendOnboardingEmail(session, req);

  res.json({
    success: true,
    emailSent: emailResult.sent,
    emailSkippedReason: emailResult.skippedReason,
    onboarding: session.onboarding,
  });
});

app.get("/api/admin/sessions/:id/onboarding/doc/:docType/url", async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  if (!storageClient || !ONBOARDING_BUCKET) {
    return res.status(503).json({ error: "Document storage is not configured" });
  }

  const { id, docType } = req.params;
  const session = await getSessionById(id);
  const doc = session?.onboarding?.documents?.find((d: any) => d.docType === docType);
  if (!doc) return res.status(404).json({ error: "Document not found" });

  try {
    const [signedUrl] = await storageClient.bucket(ONBOARDING_BUCKET).file(doc.storagePath).getSignedUrl({
      version: 'v4',
      action: 'read',
      expires: Date.now() + 15 * 60 * 1000,
    });
    return res.json({ url: signedUrl });
  } catch (err) {
    console.error("[Onboarding] Signed URL error:", err);
    return res.status(500).json({ error: "Failed to generate secure download link" });
  }
});

app.post("/api/admin/sessions/:id/onboarding/complete", async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;
  const { id } = req.params;
  const session = await getSessionById(id);
  if (session && session.onboarding) {
    session.onboarding.status = 'completed';
    session.onboarding.tokenExpiresAt = new Date().toISOString();
    await upsertSession(session);
    res.json({ success: true, onboarding: session.onboarding });
  } else {
    res.status(404).json({ error: "Not found" });
  }
});

app.delete("/api/admin/sessions/:id/onboarding/doc/:docType", async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;
  const { id, docType } = req.params;

  try {
    let deletedStoragePath: string | null = null;
    let updatedOnboarding: any = null;

    if (firestoreClient) {
      const fsClient = firestoreClient;
      const docRef = fsClient.collection("interviews").doc(id);
      const txResult = await fsClient.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        if (!snap.exists) {
          const e: any = new Error("Not found");
          e.httpStatus = 404;
          throw e;
        }
        const currentData = snap.data() || {};
        const currentOnboarding = currentData.onboarding;
        if (!currentOnboarding) {
          const e: any = new Error("Not found");
          e.httpStatus = 404;
          throw e;
        }
        const currentDocs = Array.isArray(currentOnboarding.documents) ? [...currentOnboarding.documents] : [];
        const docIdx = currentDocs.findIndex((d: any) => d.docType === docType);
        if (docIdx === -1) {
          const e: any = new Error("Document not found");
          e.httpStatus = 404;
          throw e;
        }

        const removedDoc = currentDocs[docIdx];
        const nextDocs = currentDocs.filter((d: any) => d.docType !== docType);
        const nextStatus =
          currentOnboarding.status === 'completed'
            ? 'completed'
            : computeOnboardingStatus(nextDocs, currentOnboarding.requiredDocTypes || [], true);

        const nextOnboarding = {
          ...currentOnboarding,
          documents: nextDocs,
          status: nextStatus,
        };
        tx.update(docRef, { onboarding: nextOnboarding });
        return { deletedStoragePath: removedDoc.storagePath || null, updatedOnboarding: nextOnboarding };
      });

      deletedStoragePath = txResult.deletedStoragePath;
      updatedOnboarding = txResult.updatedOnboarding;
    } else {
      const session = await getSessionById(id);
      if (!session || !session.onboarding) return res.status(404).json({ error: "Not found" });
      const currentDocs = Array.isArray(session.onboarding.documents) ? [...session.onboarding.documents] : [];
      const docIdx = currentDocs.findIndex((d: any) => d.docType === docType);
      if (docIdx === -1) return res.status(404).json({ error: "Document not found" });

      deletedStoragePath = currentDocs[docIdx].storagePath || null;
      const nextDocs = currentDocs.filter((d: any) => d.docType !== docType);
      const nextStatus =
        session.onboarding.status === 'completed'
          ? 'completed'
          : computeOnboardingStatus(nextDocs, session.onboarding.requiredDocTypes || [], true);

      session.onboarding = {
        ...session.onboarding,
        documents: nextDocs,
        status: nextStatus,
      };
      await upsertSession(session);
      updatedOnboarding = session.onboarding;
    }

    if (deletedStoragePath && storageClient && ONBOARDING_BUCKET) {
      try {
        await storageClient.bucket(ONBOARDING_BUCKET).file(deletedStoragePath).delete();
      } catch (e) {
        console.warn("[Onboarding] Storage deletion error after commit:", e);
      }
    }

    return res.json({ success: true, onboarding: updatedOnboarding });
  } catch (err: any) {
    if (err?.httpStatus) {
      return res.status(err.httpStatus).json({ error: err.message });
    }
    console.error("[Onboarding] Delete document transaction error:", err);
    return res.status(500).json({ error: "Failed to delete document" });
  }
});

app.delete("/api/admin/sessions/:id/onboarding/all", async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;
  const { id } = req.params;

  try {
    let pathsToDelete: string[] = [];
    let updatedOnboarding: any = null;

    if (firestoreClient) {
      const fsClient = firestoreClient;
      const docRef = fsClient.collection("interviews").doc(id);
      const txResult = await fsClient.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        if (!snap.exists) {
          const e: any = new Error("Not found");
          e.httpStatus = 404;
          throw e;
        }
        const currentData = snap.data() || {};
        const currentOnboarding = currentData.onboarding;
        if (!currentOnboarding) {
          const e: any = new Error("Not found");
          e.httpStatus = 404;
          throw e;
        }

        const existingDocs = Array.isArray(currentOnboarding.documents) ? currentOnboarding.documents : [];
        const docPaths = existingDocs.map((d: any) => d.storagePath).filter(Boolean);
        const nextStatus = currentOnboarding.status === 'completed' ? 'completed' : 'invited';
        const nextOnboarding = {
          ...currentOnboarding,
          documents: [],
          status: nextStatus,
        };
        tx.update(docRef, { onboarding: nextOnboarding });
        return { docPaths, updatedOnboarding: nextOnboarding };
      });
      pathsToDelete = txResult.docPaths;
      updatedOnboarding = txResult.updatedOnboarding;
    } else {
      const session = await getSessionById(id);
      if (!session || !session.onboarding) return res.status(404).json({ error: "Not found" });
      pathsToDelete = (session.onboarding.documents || []).map((d: any) => d.storagePath).filter(Boolean);
      session.onboarding = {
        ...session.onboarding,
        documents: [],
        status: session.onboarding.status === 'completed' ? 'completed' : 'invited',
      };
      await upsertSession(session);
      updatedOnboarding = session.onboarding;
    }

    if (storageClient && ONBOARDING_BUCKET) {
      for (const storagePath of pathsToDelete) {
        try {
          await storageClient.bucket(ONBOARDING_BUCKET).file(storagePath).delete();
        } catch (e) {
          console.warn("[Onboarding] Failed to delete doc from GCS:", e);
        }
      }
    }

    return res.json({ success: true, onboarding: updatedOnboarding });
  } catch (err: any) {
    if (err?.httpStatus) {
      return res.status(err.httpStatus).json({ error: err.message });
    }
    console.error("[Onboarding] Delete all documents transaction error:", err);
    return res.status(500).json({ error: "Failed to delete documents" });
  }
});


// CANDIDATE ENDPOINTS
async function getSessionByToken(token: string) {
  let sessions: any[] = [];
  if (firestoreClient) {
    try {
      const snapshot = await firestoreClient.collection("interviews").where("onboarding.token", "==", token).get();
      snapshot.forEach((doc: any) => sessions.push(doc.data()));
    } catch (e: any) {
      handleFirestoreError('Firestore token lookup error', e);
      sessions = getLocalSessions();
    }
  } else {
    sessions = getLocalSessions();
  }
  return sessions.find(s => s.onboarding && s.onboarding.token === token);
}

const handleOnboardingFileUpload: express.RequestHandler = (req, res, next) => {
  upload.single("file")(req, res, (err: any) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({
          error: "File is too large (max 10 MB)",
          code: "FILE_TOO_LARGE",
        });
      }
      console.error("[Onboarding] File upload middleware error:", err);
      return res.status(400).json({
        error: err.message || "Invalid file upload",
        code: "UPLOAD_ERROR",
      });
    }
    next();
  });
};

app.get("/api/onboarding/session", async (req, res) => {
  const { token } = req.query;
  if (typeof token !== 'string' || !token) {
    return res.status(400).json({ error: "Missing token", code: "MISSING_TOKEN" });
  }

  const session = await getSessionByToken(token);
  if (!session || !session.onboarding) {
    return res.status(404).json({ error: "Invalid token", code: "INVALID_TOKEN" });
  }

  const isExpired = new Date(session.onboarding.tokenExpiresAt).getTime() < Date.now();
  if (isExpired) {
    return res.status(403).json({ error: "Token expired", code: "TOKEN_EXPIRED" });
  }
  if (session.onboarding.status === 'completed') {
    return res.status(403).json({ error: "Onboarding completed", code: "ONBOARDING_COMPLETED" });
  }

  const userResponses = (session.messages || []).filter((m: any) => m.role === "user");
  const allUserText = userResponses.map((m: any) => m.parts?.[0]?.text || "").join(" ").toLowerCase();
  const isSpanishSpeaker = allUserText.includes("gracias") || allUserText.includes("hola") || allUserText.includes("trabajo");

  res.json({
    candidateName: session.candidateInfo?.name || "",
    language: isSpanishSpeaker ? "es" : "en",
    requiredDocTypes: session.onboarding.requiredDocTypes || [],
    optionalDocTypes: session.onboarding.optionalDocTypes || [],
    uploaded: (session.onboarding.documents || []).map((d: any) => ({
      docType: d.docType,
      fileName: d.fileName,
      uploadedAt: d.uploadedAt
    })),
    status: session.onboarding.status
  });
});

app.post("/api/onboarding/upload", handleOnboardingFileUpload, async (req, res) => {
  const { token, docType } = req.body;
  const file = req.file;

  if (!token) return res.status(400).json({ error: "Missing token", code: "MISSING_TOKEN" });
  if (!file) return res.status(400).json({ error: "Missing file", code: "MISSING_FILE" });
  if (!docType) return res.status(400).json({ error: "Missing docType", code: "INVALID_DOC_TYPE" });

  if (!storageClient || !ONBOARDING_BUCKET) {
    console.error("[Onboarding] Upload rejected: Cloud Storage bucket is not configured");
    return res.status(503).json({
      error: "Document storage is currently unavailable. Please try again later.",
      code: "STORAGE_UNAVAILABLE",
    });
  }

  const session = await getSessionByToken(token);
  if (!session || !session.onboarding) {
    return res.status(404).json({ error: "Invalid token", code: "INVALID_TOKEN" });
  }

  const isExpired = new Date(session.onboarding.tokenExpiresAt).getTime() < Date.now();
  if (isExpired) return res.status(403).json({ error: "Token expired", code: "TOKEN_EXPIRED" });
  if (session.onboarding.status === 'completed') {
    return res.status(403).json({ error: "Onboarding completed", code: "ONBOARDING_COMPLETED" });
  }

  const allowedDocTypes = [
    ...(session.onboarding.requiredDocTypes || []),
    ...(session.onboarding.optionalDocTypes || []),
  ];
  if (!allowedDocTypes.includes(docType)) {
    return res.status(400).json({ error: "Invalid docType", code: "INVALID_DOC_TYPE" });
  }

  const allowedMime = ['image/jpeg', 'image/png', 'image/heic', 'image/heif', 'application/pdf'];
  const fileExt = path.extname(file.originalname || "").toLowerCase();
  const isHeicByExt =
    (fileExt === '.heic' || fileExt === '.heif') &&
    (!file.mimetype || file.mimetype === 'application/octet-stream');

  if (!allowedMime.includes(file.mimetype) && !isHeicByExt) {
    return res.status(400).json({ error: "Unsupported file format", code: "INVALID_FORMAT" });
  }

  const effectiveContentType = isHeicByExt
    ? (fileExt === '.heif' ? 'image/heif' : 'image/heic')
    : file.mimetype;

  const filenameSanitizado = file.originalname.replace(/[^a-zA-Z0-9.\-_]/g, '_');
  const storagePath = `onboarding/${session.id}/${docType}/${crypto.randomUUID()}-${filenameSanitizado}`;

  // Step 1: Upload to Cloud Storage (no local disk fallback)
  try {
    const bucketFile = storageClient.bucket(ONBOARDING_BUCKET).file(storagePath);
    await bucketFile.save(file.buffer, {
      contentType: effectiveContentType,
      resumable: false,
    });
  } catch (gcsErr: any) {
    console.error("[Onboarding] Cloud Storage upload failed:", gcsErr);
    return res.status(503).json({
      error: "Could not persist document in cloud storage. Please try again.",
      code: "STORAGE_UNAVAILABLE",
    });
  }

  const newDoc = {
    docType,
    fileName: file.originalname,
    storagePath,
    sizeBytes: file.size,
    contentType: effectiveContentType,
    uploadedAt: new Date().toISOString(),
  };

  // Step 2: Record document atomically via Firestore transaction (or local dev fallback if firestoreClient is null)
  try {
    let finalOnboarding: any = null;
    let replacedStoragePath: string | null = null;

    if (firestoreClient) {
      const fsClient = firestoreClient;
      const docRef = fsClient.collection("interviews").doc(session.id);

      const txResult = await fsClient.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        if (!snap.exists) {
          const e: any = new Error("Invalid token");
          e.httpStatus = 404;
          e.code = "INVALID_TOKEN";
          throw e;
        }
        const currentData = snap.data() || {};
        const currentOnboarding = currentData.onboarding;
        if (!currentOnboarding || currentOnboarding.token !== token) {
          const e: any = new Error("Invalid token");
          e.httpStatus = 404;
          e.code = "INVALID_TOKEN";
          throw e;
        }
        if (new Date(currentOnboarding.tokenExpiresAt).getTime() < Date.now()) {
          const e: any = new Error("Token expired");
          e.httpStatus = 403;
          e.code = "TOKEN_EXPIRED";
          throw e;
        }
        if (currentOnboarding.status === 'completed') {
          const e: any = new Error("Onboarding completed");
          e.httpStatus = 403;
          e.code = "ONBOARDING_COMPLETED";
          throw e;
        }

        const txRequired = Array.isArray(currentOnboarding.requiredDocTypes)
          ? currentOnboarding.requiredDocTypes
          : [];
        const txOptional = Array.isArray(currentOnboarding.optionalDocTypes)
          ? currentOnboarding.optionalDocTypes
          : [];
        if (!txRequired.includes(docType) && !txOptional.includes(docType)) {
          const e: any = new Error("Invalid docType");
          e.httpStatus = 400;
          e.code = "INVALID_DOC_TYPE";
          throw e;
        }

        const nextDocs = Array.isArray(currentOnboarding.documents)
          ? [...currentOnboarding.documents]
          : [];
        const docIndex = nextDocs.findIndex((d: any) => d.docType === docType);
        let oldPath: string | null = null;

        if (docIndex > -1) {
          oldPath = nextDocs[docIndex]?.storagePath || null;
          nextDocs[docIndex] = newDoc;
        } else {
          nextDocs.push(newDoc);
        }

        const nextStatus = computeOnboardingStatus(nextDocs, txRequired, false);
        const nextOnboarding = {
          ...currentOnboarding,
          documents: nextDocs,
          status: nextStatus,
        };

        tx.update(docRef, { onboarding: nextOnboarding });
        return { nextOnboarding, oldPath };
      });

      finalOnboarding = txResult.nextOnboarding;
      replacedStoragePath = txResult.oldPath;
    } else {
      const freshSession = (await getSessionById(session.id)) || session;
      const currentOnboarding = freshSession.onboarding;
      const nextDocs = Array.isArray(currentOnboarding.documents)
        ? [...currentOnboarding.documents]
        : [];
      const docIndex = nextDocs.findIndex((d: any) => d.docType === docType);
      if (docIndex > -1) {
        replacedStoragePath = nextDocs[docIndex]?.storagePath || null;
        nextDocs[docIndex] = newDoc;
      } else {
        nextDocs.push(newDoc);
      }

      const nextStatus = computeOnboardingStatus(
        nextDocs,
        currentOnboarding.requiredDocTypes || [],
        false
      );
      freshSession.onboarding = {
        ...currentOnboarding,
        documents: nextDocs,
        status: nextStatus,
      };
      await upsertSession(freshSession);
      finalOnboarding = freshSession.onboarding;
    }

    // Step 3: Delete replaced GCS file ONLY after the transaction has committed
    if (replacedStoragePath && replacedStoragePath !== storagePath) {
      try {
        await storageClient.bucket(ONBOARDING_BUCKET).file(replacedStoragePath).delete();
      } catch (delErr) {
        console.warn("[Onboarding] Failed to delete replaced GCS object:", delErr);
      }
    }

    return res.json({
      success: true,
      status: finalOnboarding.status,
      uploaded: (finalOnboarding.documents || []).map((d: any) => ({
        docType: d.docType,
        fileName: d.fileName,
        uploadedAt: d.uploadedAt,
      })),
    });
  } catch (err: any) {
    // Transaction/persistence failed: clean up the newly uploaded GCS object
    try {
      await storageClient.bucket(ONBOARDING_BUCKET).file(storagePath).delete();
    } catch (cleanupErr) {
      console.warn("[Onboarding] Failed to clean up orphaned GCS object:", cleanupErr);
    }

    if (err?.httpStatus) {
      return res.status(err.httpStatus).json({ error: err.message, code: err.code || "UPLOAD_ERROR" });
    }
    console.error("[Onboarding] Upload transaction error:", err);
    return res.status(500).json({ error: "Failed to save document metadata", code: "UPLOAD_ERROR" });
  }
});

// ============================================================================
// INTERVIEW APPOINTMENTS & RINGCENTRAL SMS SUBSYSTEM
// ============================================================================

export interface InterviewAppointmentRecord {
  id: string;
  sessionId: string;
  candidateName: string;
  candidatePhone: string;
  candidateEmail: string;
  startUtc: string; // ISO
  endUtc: string;   // ISO
  status: 'pending' | 'confirmed' | 'reschedule_requested' | 'cancelled';
  type?: 'interview' | 'blocked';
  token: string;
  createdAt: string;
  updatedAt: string;
  createdByLang?: 'en' | 'es';
  notes?: string;
  smsSent?: boolean;
}

export const ALLOWED_SLOT_DURATIONS: number[] = [15, 30, 45, 60, 90, 120];

export interface DayScheduleRecord {
  dayOfWeek: number; // 0=Sun, 1=Mon, ..., 6=Sat
  enabled: boolean;
  startHour: number; // 0..23 (Florida / ET)
  endHour: number;   // 0..23 (Florida / ET)
}

export interface AppSettingsRecord {
  interviewLocationName: string;
  interviewLocationAddress: string;
  scheduleByDay: DayScheduleRecord[];
  slotDurationMinutes: number;
  // Legacy fields for backward compatibility:
  scheduleDays?: number[];
  scheduleStartHour?: number;
  scheduleEndHour?: number;
}

const DEFAULT_SCHEDULE_BY_DAY: DayScheduleRecord[] = [
  { dayOfWeek: 0, enabled: true, startHour: 9, endHour: 17 }, // Sun
  { dayOfWeek: 1, enabled: true, startHour: 9, endHour: 17 }, // Mon
  { dayOfWeek: 2, enabled: true, startHour: 9, endHour: 17 }, // Tue
  { dayOfWeek: 3, enabled: true, startHour: 9, endHour: 17 }, // Wed
  { dayOfWeek: 4, enabled: true, startHour: 9, endHour: 17 }, // Thu
  { dayOfWeek: 5, enabled: true, startHour: 9, endHour: 17 }, // Fri
  { dayOfWeek: 6, enabled: true, startHour: 9, endHour: 17 }, // Sat
];

const DEFAULT_SETTINGS: AppSettingsRecord = {
  interviewLocationName: "10-4 Truck Parts (Company Office)",
  interviewLocationAddress: "5570 Lee St, Ste 8, Lehigh Acres, FL 33971",
  scheduleByDay: DEFAULT_SCHEDULE_BY_DAY,
  scheduleDays: [0, 1, 2, 3, 4, 5, 6],
  scheduleStartHour: 9,
  scheduleEndHour: 17,
  slotDurationMinutes: 60
};

function normalizeSettings(raw: any): AppSettingsRecord {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_SETTINGS };
  }

  const locationName = typeof raw.interviewLocationName === "string" && raw.interviewLocationName.trim()
    ? raw.interviewLocationName.trim()
    : DEFAULT_SETTINGS.interviewLocationName;

  const locationAddress = typeof raw.interviewLocationAddress === "string" && raw.interviewLocationAddress.trim()
    ? raw.interviewLocationAddress.trim()
    : DEFAULT_SETTINGS.interviewLocationAddress;

  const duration = ALLOWED_SLOT_DURATIONS.includes(Number(raw.slotDurationMinutes))
    ? Number(raw.slotDurationMinutes)
    : 60;

  // Build or migrate scheduleByDay
  let scheduleByDay: DayScheduleRecord[];

  if (Array.isArray(raw.scheduleByDay) && raw.scheduleByDay.length > 0) {
    scheduleByDay = [];
    for (let day = 0; day <= 6; day++) {
      const found = raw.scheduleByDay.find((d: any) => Number(d?.dayOfWeek) === day);
      if (found) {
        const enabled = Boolean(found.enabled);
        let sHour = Number(found.startHour);
        let eHour = Number(found.endHour);
        if (isNaN(sHour) || sHour < 0 || sHour > 23) sHour = 9;
        if (isNaN(eHour) || eHour < 0 || eHour > 23) eHour = 17;
        if (sHour >= eHour) {
          sHour = 9;
          eHour = 17;
        }
        scheduleByDay.push({ dayOfWeek: day, enabled, startHour: sHour, endHour: eHour });
      } else {
        scheduleByDay.push({ dayOfWeek: day, enabled: false, startHour: 9, endHour: 17 });
      }
    }
  } else {
    // Migration from legacy settings: scheduleDays + scheduleStartHour + scheduleEndHour
    const legacyDays: number[] = Array.isArray(raw.scheduleDays) ? raw.scheduleDays.map(Number) : [0, 1, 2, 3, 4, 5, 6];
    const legacyStart = Number(raw.scheduleStartHour) >= 0 && Number(raw.scheduleStartHour) <= 23 ? Number(raw.scheduleStartHour) : 9;
    const legacyEnd = Number(raw.scheduleEndHour) >= 0 && Number(raw.scheduleEndHour) <= 23 ? Number(raw.scheduleEndHour) : 17;
    const safeStart = legacyStart < legacyEnd ? legacyStart : 9;
    const safeEnd = legacyStart < legacyEnd ? legacyEnd : 17;

    scheduleByDay = [];
    for (let day = 0; day <= 6; day++) {
      scheduleByDay.push({
        dayOfWeek: day,
        enabled: legacyDays.includes(day),
        startHour: safeStart,
        endHour: safeEnd
      });
    }
  }

  const enabledDays = scheduleByDay.filter(d => d.enabled).map(d => d.dayOfWeek);

  return {
    interviewLocationName: locationName,
    interviewLocationAddress: locationAddress,
    scheduleByDay,
    slotDurationMinutes: duration,
    scheduleDays: enabledDays,
    scheduleStartHour: scheduleByDay.find(d => d.enabled)?.startHour ?? 9,
    scheduleEndHour: scheduleByDay.find(d => d.enabled)?.endHour ?? 17
  };
}

const APPOINTMENTS_FILE = path.join(DATA_DIR, "appointments.json");
const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");

function ensureAppointmentsDataFile() {
  ensureLocalDataFile();
  if (!fs.existsSync(APPOINTMENTS_FILE)) {
    fs.writeFileSync(APPOINTMENTS_FILE, JSON.stringify([]), "utf-8");
  }
}

function ensureSettingsDataFile() {
  ensureLocalDataFile();
  if (!fs.existsSync(SETTINGS_FILE)) {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(DEFAULT_SETTINGS, null, 2), "utf-8");
  }
}

function getLocalAppointments(): InterviewAppointmentRecord[] {
  ensureAppointmentsDataFile();
  try {
    const raw = fs.readFileSync(APPOINTMENTS_FILE, "utf-8");
    return JSON.parse(raw);
  } catch (err) {
    console.error("[LocalStorage] Error reading appointments file:", err);
    return [];
  }
}

function saveLocalAppointments(appts: InterviewAppointmentRecord[]) {
  ensureAppointmentsDataFile();
  try {
    fs.writeFileSync(APPOINTMENTS_FILE, JSON.stringify(appts, null, 2), "utf-8");
  } catch (err) {
    console.error("[LocalStorage] Error writing appointments file:", err);
  }
}

function getLocalSettings(): AppSettingsRecord {
  ensureSettingsDataFile();
  try {
    const raw = fs.readFileSync(SETTINGS_FILE, "utf-8");
    return normalizeSettings(JSON.parse(raw));
  } catch (err) {
    console.error("[LocalStorage] Error reading settings file:", err);
    return DEFAULT_SETTINGS;
  }
}

function saveLocalSettings(settings: AppSettingsRecord) {
  ensureSettingsDataFile();
  try {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), "utf-8");
  } catch (err) {
    console.error("[LocalStorage] Error writing settings file:", err);
  }
}

async function getStoredSettings(): Promise<AppSettingsRecord> {
  if (firestoreClient) {
    try {
      const doc = await firestoreClient.collection("appSettings").doc("config").get();
      if (doc.exists) {
        return normalizeSettings(doc.data());
      }
    } catch (fsErr) {
      handleFirestoreError('Firestore get settings error', fsErr);
    }
  }
  return getLocalSettings();
}

async function updateStoredSettings(settingsUpdate: Partial<AppSettingsRecord>): Promise<AppSettingsRecord> {
  const current = await getStoredSettings();
  const rawCombined = {
    ...current,
    ...settingsUpdate
  };
  const updated = normalizeSettings(rawCombined);

  if (firestoreClient) {
    try {
      await firestoreClient.collection("appSettings").doc("config").set(updated, { merge: true });
    } catch (fsErr) {
      handleFirestoreError('Firestore update settings error', fsErr);
    }
  }
  saveLocalSettings(updated);
  return updated;
}

async function syncLocalAppointmentsToFirestoreIfEmpty() {
  if (!firestoreClient) return;
  try {
    const snapshot = await firestoreClient.collection("interviewAppointments").limit(1).get();
    if (snapshot.empty) {
      const local = getLocalAppointments();
      if (local.length > 0) {
        console.log(`[Storage] Seeding ${local.length} existing local appointments to Cloud Firestore...`);
        for (const item of local) {
          await firestoreClient.collection("interviewAppointments").doc(item.id).set(item, { merge: true });
        }
        console.log("[Storage] Cloud Firestore appointments seeded successfully.");
      }
    }
  } catch (e) {
    handleFirestoreError('Cloud Firestore initial appointments check', e);
  }
}
syncLocalAppointmentsToFirestoreIfEmpty();

async function getStoredAppointments(): Promise<InterviewAppointmentRecord[]> {
  if (firestoreClient) {
    try {
      const snapshot = await firestoreClient.collection("interviewAppointments").get();
      const list: InterviewAppointmentRecord[] = [];
      snapshot.forEach((docSnap) => {
        list.push(docSnap.data() as InterviewAppointmentRecord);
      });
      return list;
    } catch (fsErr) {
      handleFirestoreError('Firestore appointments read error', fsErr);
    }
  }
  return getLocalAppointments();
}

async function getAppointmentById(id: string): Promise<InterviewAppointmentRecord | null> {
  if (firestoreClient) {
    try {
      const docSnap = await firestoreClient.collection("interviewAppointments").doc(id).get();
      if (docSnap.exists) {
        return docSnap.data() as InterviewAppointmentRecord;
      }
    } catch (fsErr) {
      handleFirestoreError('Firestore appointment by id error', fsErr);
    }
  }
  return getLocalAppointments().find((a) => a.id === id) || null;
}

async function getAppointmentByToken(token: string): Promise<InterviewAppointmentRecord | null> {
  if (firestoreClient) {
    try {
      const snapshot = await firestoreClient.collection("interviewAppointments").where("token", "==", token).limit(1).get();
      if (!snapshot.empty) {
        return snapshot.docs[0].data() as InterviewAppointmentRecord;
      }
    } catch (fsErr) {
      handleFirestoreError('Firestore appointment by token error', fsErr);
    }
  }
  return getLocalAppointments().find((a) => a.token === token) || null;
}

async function getActiveAppointmentBySessionId(sessionId: string): Promise<InterviewAppointmentRecord | null> {
  const all = await getStoredAppointments();
  const sessionAppts = all
    .filter((a) => a.sessionId === sessionId)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  
  const active = sessionAppts.find((a) => a.status !== 'cancelled');
  return active || sessionAppts[0] || null;
}

async function upsertAppointment(appt: InterviewAppointmentRecord): Promise<void> {
  if (firestoreClient) {
    try {
      await firestoreClient.collection("interviewAppointments").doc(appt.id).set(appt, { merge: true });
    } catch (fsErr) {
      handleFirestoreError('Firestore upsert appointment error', fsErr);
    }
  }
  const local = getLocalAppointments();
  const idx = local.findIndex((a) => a.id === appt.id);
  if (idx >= 0) {
    local[idx] = appt;
  } else {
    local.push(appt);
  }
  saveLocalAppointments(local);
}

// ----------------------------------------------------------------------------
// Florida (America/New_York) Timezone & Slot Helper Functions
// ----------------------------------------------------------------------------
function getFloridaDayOfWeek(dateStr: string): number {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dateObj = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const dayName = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short" }).format(dateObj);
  const dayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return dayMap[dayName] ?? 0;
}

function getFloridaSlotIso(dateStr: string, totalMinutes: number): string {
  const hour = Math.floor(totalMinutes / 60);
  const min = totalMinutes % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  const guess = new Date(`${dateStr}T${pad(hour)}:${pad(min)}:00Z`);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: false
  }).formatToParts(guess);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  const nyHour = parseInt(p.hour === "24" ? "00" : p.hour, 10);
  const nyMin = parseInt(p.minute, 10);
  const diffMinutes = (hour * 60 + min) - (nyHour * 60 + nyMin);
  return new Date(guess.getTime() + diffMinutes * 60000).toISOString();
}

function formatFloridaDateTime(isoString: string, lang: 'en' | 'es' = 'en'): string {
  const d = new Date(isoString);
  const formatted = new Intl.DateTimeFormat(lang === "es" ? "es-US" : "en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true
  }).format(d);
  return `${formatted} ET`;
}

function formatFloridaSlotLabel(startIso: string, durationMinutes: number = 60): string {
  const startDate = new Date(startIso);
  const endDate = new Date(startDate.getTime() + durationMinutes * 60000);
  const timeFormat = (d: Date) => new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "2-digit",
    hour12: true
  }).format(d);
  return `${timeFormat(startDate)} - ${timeFormat(endDate)} ET`;
}

function isValidFloridaSlot(isoString: string, settings: AppSettingsRecord): boolean {
  const d = new Date(isoString);
  if (isNaN(d.getTime())) return false;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    weekday: "short",
    hour12: false
  }).formatToParts(d);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  const dayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const dayOfWeek = dayMap[p.weekday] ?? 0;

  const dayRule = (settings.scheduleByDay || []).find((day) => day.dayOfWeek === dayOfWeek);
  if (!dayRule || !dayRule.enabled) return false;

  const hour = parseInt(p.hour === "24" ? "00" : p.hour, 10);
  const min = parseInt(p.minute, 10);
  const sec = parseInt(p.second, 10);
  if (sec !== 0) return false;

  const totalMinutes = hour * 60 + min;
  const startMinutes = dayRule.startHour * 60;
  const endMinutes = dayRule.endHour * 60;
  const duration = settings.slotDurationMinutes || 60;

  if (totalMinutes < startMinutes || totalMinutes + duration > endMinutes) return false;
  if ((totalMinutes - startMinutes) % duration !== 0) return false;
  return true;
}

function getDailyFloridaSlots(
  dateStr: string,
  allAppointments: InterviewAppointmentRecord[],
  excludeAppointmentId?: string,
  settings: AppSettingsRecord = DEFAULT_SETTINGS
) {
  const dayOfWeek = getFloridaDayOfWeek(dateStr);
  const dayRule = (settings.scheduleByDay || []).find((day) => day.dayOfWeek === dayOfWeek);
  if (!dayRule || !dayRule.enabled) {
    return [];
  }

  const duration = settings.slotDurationMinutes || 60;
  const startMin = dayRule.startHour * 60;
  const endMin = dayRule.endHour * 60;

  const slots = [];
  for (let m = startMin; m + duration <= endMin; m += duration) {
    const startUtc = getFloridaSlotIso(dateStr, m);
    const endUtc = new Date(new Date(startUtc).getTime() + duration * 60000).toISOString();
    const label = formatFloridaSlotLabel(startUtc, duration);
    const taken = allAppointments.some((a) => 
      a.status !== 'cancelled' &&
      a.startUtc === startUtc &&
      (!excludeAppointmentId || a.id !== excludeAppointmentId)
    );
    slots.push({
      startUtc,
      endUtc,
      label,
      taken
    });
  }
  return slots;
}

function getFloridaTodayDateString(): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date());
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

function addDaysToDateString(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split("-").map((v) => parseInt(v, 10));
  const dateObj = new Date(Date.UTC(y, m - 1, d + days, 12, 0, 0));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${dateObj.getUTCFullYear()}-${pad(dateObj.getUTCMonth() + 1)}-${pad(dateObj.getUTCDate())}`;
}

// ----------------------------------------------------------------------------
// RingCentral SMS Integration
// ----------------------------------------------------------------------------
interface RingCentralTokenCache {
  accessToken: string;
  expiresAt: number;
}
let rcTokenCache: RingCentralTokenCache | null = null;

async function getRingCentralAccessToken(): Promise<string | null> {
  const clientId = process.env.RINGCENTRAL_CLIENT_ID;
  const clientSecret = process.env.RINGCENTRAL_CLIENT_SECRET;
  const jwt = process.env.RINGCENTRAL_JWT;
  const serverUrl = (process.env.RINGCENTRAL_SERVER_URL || "https://platform.ringcentral.com").replace(/\/$/, "");

  if (!clientId || !clientSecret || !jwt) {
    console.warn("[RingCentral] Missing RINGCENTRAL_CLIENT_ID, RINGCENTRAL_CLIENT_SECRET, or RINGCENTRAL_JWT in environment");
    return null;
  }

  if (rcTokenCache && rcTokenCache.expiresAt > Date.now() + 60000) {
    return rcTokenCache.accessToken;
  }

  try {
    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    const bodyParams = new URLSearchParams();
    bodyParams.set("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer");
    bodyParams.set("assertion", jwt);

    const resp = await fetch(`${serverUrl}/restapi/oauth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Authorization": `Basic ${basicAuth}`
      },
      body: bodyParams.toString()
    });

    if (!resp.ok) {
      const errText = await resp.text();
      console.warn(`[RingCentral] Token exchange failed HTTP ${resp.status}:`, errText);
      return null;
    }

    const data = await resp.json() as any;
    if (data.access_token) {
      rcTokenCache = {
        accessToken: data.access_token,
        expiresAt: Date.now() + ((data.expires_in || 3600) * 1000)
      };
      return data.access_token;
    }
    return null;
  } catch (err: any) {
    console.warn("[RingCentral] Token exchange error:", err?.message || err);
    return null;
  }
}

function normalizePhoneForSms(rawPhone: string): string {
  if (!rawPhone) return "";
  const cleaned = rawPhone.replace(/[^\d+]/g, "");
  if (cleaned.startsWith("+")) return cleaned;
  const digits = cleaned.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return cleaned ? `+${cleaned}` : "";
}

async function sendInterviewSms(toPhone: string, text: string): Promise<boolean> {
  const fromNumber = process.env.RINGCENTRAL_FROM_NUMBER;
  const serverUrl = (process.env.RINGCENTRAL_SERVER_URL || "https://platform.ringcentral.com").replace(/\/$/, "");

  if (!fromNumber) {
    console.warn("[RingCentral] RINGCENTRAL_FROM_NUMBER is not configured.");
    return false;
  }

  const normalizedTo = normalizePhoneForSms(toPhone);
  if (!normalizedTo) {
    console.warn(`[RingCentral] Invalid or empty recipient phone: "${toPhone}"`);
    return false;
  }

  const token = await getRingCentralAccessToken();
  if (!token) {
    console.warn("[RingCentral] Could not obtain access token, SMS not sent.");
    return false;
  }

  try {
    const resp = await fetch(`${serverUrl}/restapi/v1.0/account/~/extension/~/sms`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${token}`
      },
      body: JSON.stringify({
        from: { phoneNumber: normalizePhoneForSms(fromNumber) },
        to: [{ phoneNumber: normalizedTo }],
        text: text
      })
    });

    if (!resp.ok) {
      const errText = await resp.text();
      console.warn(`[RingCentral] Send SMS failed HTTP ${resp.status}:`, errText);
      return false;
    }

    console.log(`[RingCentral] SMS successfully sent to ${normalizedTo}`);
    return true;
  } catch (err: any) {
    console.warn("[RingCentral] Error sending SMS:", err?.message || err);
    return false;
  }
}

// ----------------------------------------------------------------------------
// Admin Settings Endpoints
// ----------------------------------------------------------------------------

app.get("/api/admin/settings", appointmentAdminLimiter, async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  try {
    const settings = await getStoredSettings();
    res.json({ settings });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to load settings" });
  }
});

app.put("/api/admin/settings", appointmentAdminLimiter, async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  try {
    const {
      interviewLocationName,
      interviewLocationAddress,
      scheduleByDay,
      slotDurationMinutes,
      scheduleDays,
      scheduleStartHour,
      scheduleEndHour
    } = req.body || {};

    // Validate slotDurationMinutes if provided
    if (slotDurationMinutes !== undefined) {
      const durationNum = Number(slotDurationMinutes);
      if (!ALLOWED_SLOT_DURATIONS.includes(durationNum)) {
        return res.status(400).json({
          error: "Invalid slot duration. Allowed values: 15, 30, 45, 60, 90, 120 minutes."
        });
      }
    }

    // Validate scheduleByDay if provided
    if (scheduleByDay !== undefined) {
      if (!Array.isArray(scheduleByDay)) {
        return res.status(400).json({ error: "scheduleByDay must be an array." });
      }
      for (const day of scheduleByDay) {
        const dOfWeek = Number(day?.dayOfWeek);
        if (isNaN(dOfWeek) || dOfWeek < 0 || dOfWeek > 6) {
          return res.status(400).json({ error: "Each day must have a valid dayOfWeek between 0 and 6." });
        }
        const sHour = Number(day?.startHour);
        const eHour = Number(day?.endHour);
        if (isNaN(sHour) || sHour < 0 || sHour > 23 || isNaN(eHour) || eHour < 0 || eHour > 23) {
          return res.status(400).json({ error: "Hours must be in range 0–23." });
        }
        if (sHour >= eHour) {
          return res.status(400).json({
            error: `Start hour (${sHour}) must be less than end hour (${eHour}) for day ${dOfWeek}.`
          });
        }
      }
    }

    const updated = await updateStoredSettings({
      interviewLocationName: typeof interviewLocationName === "string" ? interviewLocationName.trim() : undefined,
      interviewLocationAddress: typeof interviewLocationAddress === "string" ? interviewLocationAddress.trim() : undefined,
      scheduleByDay: Array.isArray(scheduleByDay) ? scheduleByDay : undefined,
      scheduleDays: Array.isArray(scheduleDays) ? scheduleDays.map(Number) : undefined,
      scheduleStartHour: scheduleStartHour !== undefined ? Number(scheduleStartHour) : undefined,
      scheduleEndHour: scheduleEndHour !== undefined ? Number(scheduleEndHour) : undefined,
      slotDurationMinutes: slotDurationMinutes !== undefined ? Number(slotDurationMinutes) : undefined
    });

    res.json({ success: true, settings: updated });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to update settings" });
  }
});

// ----------------------------------------------------------------------------
// Admin Appointment & Calendar Endpoints
// ----------------------------------------------------------------------------

app.get("/api/admin/appointments", appointmentAdminLimiter, async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  try {
    const { status, from, to, type } = req.query;
    let list = await getStoredAppointments();

    if (status && typeof status === "string") {
      list = list.filter((a) => a.status === status);
    }
    if (type && typeof type === "string") {
      list = list.filter((a) => (a.type || 'interview') === type);
    }
    if (from && typeof from === "string") {
      list = list.filter((a) => a.startUtc >= from);
    }
    if (to && typeof to === "string") {
      list = list.filter((a) => a.startUtc <= to);
    }

    list.sort((a, b) => new Date(a.startUtc).getTime() - new Date(b.startUtc).getTime());

    const enriched = list.map((a) => ({
      ...a,
      label: formatFloridaDateTime(a.startUtc, a.createdByLang || 'en')
    }));

    res.json({ appointments: enriched });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to list appointments" });
  }
});

app.post("/api/admin/appointments/block", appointmentAdminLimiter, async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { startUtc, notes } = req.body || {};
  if (!startUtc || typeof startUtc !== "string") {
    return res.status(400).json({ error: "Missing startUtc" });
  }

  const settings = await getStoredSettings();
  if (!isValidFloridaSlot(startUtc, settings)) {
    return res.status(400).json({ error: "Selected slot does not match configured schedule rules." });
  }

  const allAppointments = await getStoredAppointments();
  const isTaken = allAppointments.some((a) => a.status !== 'cancelled' && a.startUtc === startUtc);
  if (isTaken) {
    return res.status(409).json({ error: "This time slot is already occupied or blocked." });
  }

  const duration = settings.slotDurationMinutes || 60;
  const endUtc = new Date(new Date(startUtc).getTime() + duration * 60000).toISOString();

  const blockAppt: InterviewAppointmentRecord = {
    id: crypto.randomUUID(),
    sessionId: "blocked",
    candidateName: "Bloqueado / Blocked",
    candidatePhone: "",
    candidateEmail: "",
    startUtc,
    endUtc,
    status: "confirmed",
    type: "blocked",
    token: crypto.randomBytes(24).toString("hex"),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    notes: typeof notes === "string" ? notes.trim() : "Bloqueo administrativo",
    smsSent: false
  };

  await upsertAppointment(blockAppt);
  res.json({ success: true, appointment: blockAppt });
});

app.post("/api/admin/appointments/:id/unblock", appointmentAdminLimiter, async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { id } = req.params;
  const appt = await getAppointmentById(id);
  if (!appt) {
    return res.status(404).json({ error: "Blocked slot not found" });
  }

  appt.status = 'cancelled';
  appt.updatedAt = new Date().toISOString();
  await upsertAppointment(appt);

  res.json({ success: true });
});

app.get("/api/admin/appointments/availability", appointmentAdminLimiter, async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const dateStr = String(req.query.date || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return res.status(400).json({ error: "Invalid date format. Expected YYYY-MM-DD." });
  }

  try {
    const excludeId = req.query.excludeId ? String(req.query.excludeId) : undefined;
    const settings = await getStoredSettings();
    const appointments = await getStoredAppointments();
    const slots = getDailyFloridaSlots(dateStr, appointments, excludeId, settings);
    res.json({ date: dateStr, slots });
  } catch (err: any) {
    console.error("[Appointments] Availability check error:", err);
    res.status(500).json({ error: err.message || "Failed to check availability" });
  }
});

app.post("/api/admin/sessions/:id/schedule-interview", appointmentAdminLimiter, async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { id } = req.params;
  const { startUtc, lang = 'en', notes } = req.body || {};

  if (!startUtc || typeof startUtc !== "string") {
    return res.status(400).json({ error: "Missing or invalid startUtc" });
  }

  const settings = await getStoredSettings();
  if (!isValidFloridaSlot(startUtc, settings)) {
    return res.status(400).json({ error: "Selected slot does not match configured interview schedule rules." });
  }

  const sessions = await getStoredSessions();
  const session = sessions.find((s) => s.id === id);
  if (!session) {
    return res.status(404).json({ error: "Candidate session not found" });
  }

  // Check double-booking
  const allAppointments = await getStoredAppointments();
  const isTaken = allAppointments.some((a) => a.status !== 'cancelled' && a.startUtc === startUtc);
  if (isTaken) {
    return res.status(409).json({ error: "This time slot is already booked. Please choose another." });
  }

  // Cancel prior active appointments for this candidate
  const prior = allAppointments.filter((a) => a.sessionId === id && a.status !== 'cancelled');
  for (const p of prior) {
    p.status = 'cancelled';
    p.updatedAt = new Date().toISOString();
    await upsertAppointment(p);
  }

  const token = crypto.randomBytes(24).toString("hex");
  const duration = settings.slotDurationMinutes || 60;
  const endUtc = new Date(new Date(startUtc).getTime() + duration * 60000).toISOString();
  const effectiveLang: 'en' | 'es' = lang === 'es' ? 'es' : 'en';

  const appointment: InterviewAppointmentRecord = {
    id: crypto.randomUUID(),
    sessionId: session.id,
    candidateName: session.candidateInfo?.name || "Candidate",
    candidatePhone: session.candidateInfo?.phone || "",
    candidateEmail: session.candidateInfo?.email || "",
    startUtc,
    endUtc,
    status: 'pending',
    type: 'interview',
    token,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    createdByLang: effectiveLang,
    notes: typeof notes === "string" ? notes.trim() : undefined,
    smsSent: false
  };

  // Build confirmation link
  const appUrl = (process.env.APP_URL ? process.env.APP_URL.trim() : "").replace(/\/$/, "");
  const baseOrigin = appUrl || `${req.protocol}://${req.get("host")}`;
  const confirmLink = `${baseOrigin}/confirm-interview?token=${token}`;

  // Send SMS via RingCentral
  let smsSent = false;
  let smsSkippedReason: string | undefined;
  if (!isProductionService()) {
    console.warn(`[Appointments] SMS skipped: non-production service (K_SERVICE=${process.env.K_SERVICE || 'unset'})`);
    smsSkippedReason = "non_production";
  } else if (appointment.candidatePhone) {
    const formattedTime = formatFloridaDateTime(appointment.startUtc, effectiveLang);
    const locName = settings.interviewLocationName;
    const locAddr = settings.interviewLocationAddress;
    const smsText = effectiveLang === 'es'
      ? `Hola ${appointment.candidateName}, te invitamos a tu 2ª entrevista presencial para Ellianos Coffee el ${formattedTime} en nuestra oficina: ${locName}, ${locAddr}. Confirma o reagenda aquí: ${confirmLink}`
      : `Hi ${appointment.candidateName}, you're invited to your in-person 2nd interview for Ellianos Coffee on ${formattedTime} at our office: ${locName}, ${locAddr}. Confirm or reschedule here: ${confirmLink}`;

    smsSent = await sendInterviewSms(appointment.candidatePhone, smsText);
  } else {
    console.warn(`[Appointments] Candidate ${session.id} has no phone number, skipping SMS`);
  }

  appointment.smsSent = smsSent;
  await upsertAppointment(appointment);

  res.json({
    success: true,
    appointment,
    smsSent,
    ...(smsSkippedReason ? { smsSkippedReason } : {}),
    confirmLink
  });
});

app.post("/api/admin/appointments/:id/cancel", appointmentAdminLimiter, async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { id } = req.params;
  const appointment = await getAppointmentById(id);
  if (!appointment) {
    return res.status(404).json({ error: "Appointment not found" });
  }

  appointment.status = 'cancelled';
  appointment.updatedAt = new Date().toISOString();
  await upsertAppointment(appointment);

  res.json({ success: true, appointment });
});

app.post("/api/admin/appointments/:id/reschedule", appointmentAdminLimiter, async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { id } = req.params;
  const { startUtc } = req.body || {};

  if (!startUtc || typeof startUtc !== "string") {
    return res.status(400).json({ error: "Missing startUtc" });
  }

  const settings = await getStoredSettings();
  if (!isValidFloridaSlot(startUtc, settings)) {
    return res.status(400).json({ error: "Selected slot does not match configured interview schedule rules." });
  }

  const appointment = await getAppointmentById(id);
  if (!appointment) {
    return res.status(404).json({ error: "Appointment not found" });
  }

  // Check double-booking (excluding this appointment)
  const allAppointments = await getStoredAppointments();
  const isTaken = allAppointments.some((a) => a.id !== id && a.status !== 'cancelled' && a.startUtc === startUtc);
  if (isTaken) {
    return res.status(409).json({ error: "This time slot is already booked. Please choose another." });
  }

  const duration = settings.slotDurationMinutes || 60;
  appointment.startUtc = startUtc;
  appointment.endUtc = new Date(new Date(startUtc).getTime() + duration * 60000).toISOString();
  appointment.status = 'pending';
  appointment.updatedAt = new Date().toISOString();

  // Resend SMS
  let smsSent = false;
  let smsSkippedReason: string | undefined;
  const appUrl = (process.env.APP_URL ? process.env.APP_URL.trim() : "").replace(/\/$/, "");
  const baseOrigin = appUrl || `${req.protocol}://${req.get("host")}`;
  const confirmLink = `${baseOrigin}/confirm-interview?token=${appointment.token}`;
  const lang = appointment.createdByLang || 'en';

  if (!isProductionService()) {
    console.warn(`[Appointments] Reschedule SMS skipped: non-production service (K_SERVICE=${process.env.K_SERVICE || 'unset'})`);
    smsSkippedReason = "non_production";
  } else if (appointment.candidatePhone) {
    const formattedTime = formatFloridaDateTime(appointment.startUtc, lang);
    const locName = settings.interviewLocationName;
    const locAddr = settings.interviewLocationAddress;
    const smsText = lang === 'es'
      ? `Hola ${appointment.candidateName}, el horario de tu 2ª entrevista para Ellianos Coffee ha sido actualizado para ${formattedTime} en nuestra oficina: ${locName}, ${locAddr}. Revisa y confirma aquí: ${confirmLink}`
      : `Hi ${appointment.candidateName}, your 2nd interview for Ellianos Coffee has been updated to ${formattedTime} at our office: ${locName}, ${locAddr}. Review and confirm here: ${confirmLink}`;

    smsSent = await sendInterviewSms(appointment.candidatePhone, smsText);
  }

  appointment.smsSent = smsSent;
  await upsertAppointment(appointment);

  res.json({
    success: true,
    appointment,
    smsSent,
    ...(smsSkippedReason ? { smsSkippedReason } : {}),
    confirmLink
  });
});

app.get("/api/admin/sessions/:id/appointment", appointmentAdminLimiter, async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { id } = req.params;
  const appointment = await getActiveAppointmentBySessionId(id);
  res.json({ appointment: appointment || null });
});

// ----------------------------------------------------------------------------
// Candidate Token-Based Endpoints
// ----------------------------------------------------------------------------

app.get("/api/appointment", appointmentCandidateLimiter, async (req, res) => {
  const token = String(req.query.token || "").trim();
  if (!token) {
    return res.status(400).json({ error: "Missing appointment token" });
  }

  const appointment = await getAppointmentByToken(token);
  if (!appointment || appointment.status === 'cancelled') {
    return res.status(404).json({ error: "Appointment not found or has been cancelled." });
  }

  const settings = await getStoredSettings();

  // Calculate upcoming available slots for next 14 days
  const allAppointments = await getStoredAppointments();
  const availableSlots: Array<{ date: string; startUtc: string; endUtc: string; label: string }> = [];

  const todayStr = getFloridaTodayDateString();
  const nowTime = Date.now();

  for (let i = 1; i <= 14; i++) {
    const dateStr = addDaysToDateString(todayStr, i);
    const daySlots = getDailyFloridaSlots(dateStr, allAppointments, appointment.id, settings);
    for (const s of daySlots) {
      if (!s.taken && new Date(s.startUtc).getTime() > nowTime + 2 * 3600000) {
        availableSlots.push({
          date: dateStr,
          startUtc: s.startUtc,
          endUtc: s.endUtc,
          label: s.label
        });
      }
    }
  }

  res.json({
    candidateName: appointment.candidateName,
    candidatePhone: appointment.candidatePhone,
    candidateEmail: appointment.candidateEmail,
    startUtc: appointment.startUtc,
    endUtc: appointment.endUtc,
    label: formatFloridaDateTime(appointment.startUtc, appointment.createdByLang || 'en'),
    status: appointment.status,
    language: appointment.createdByLang || 'en',
    notes: appointment.notes,
    interviewLocationName: settings.interviewLocationName,
    interviewLocationAddress: settings.interviewLocationAddress,
    availableSlots
  });
});

app.post("/api/appointment/confirm", appointmentCandidateLimiter, async (req, res) => {
  const token = String(req.query.token || "").trim();
  if (!token) {
    return res.status(400).json({ error: "Missing appointment token" });
  }

  const appointment = await getAppointmentByToken(token);
  if (!appointment || appointment.status === 'cancelled') {
    return res.status(404).json({ error: "Appointment not found or has been cancelled." });
  }

  appointment.status = 'confirmed';
  appointment.updatedAt = new Date().toISOString();
  await upsertAppointment(appointment);

  console.log(`[Appointments] Candidate ${appointment.candidateName} confirmed appointment for ${appointment.startUtc}`);

  res.json({
    success: true,
    appointment: {
      id: appointment.id,
      candidateName: appointment.candidateName,
      startUtc: appointment.startUtc,
      endUtc: appointment.endUtc,
      status: appointment.status,
      label: formatFloridaDateTime(appointment.startUtc, appointment.createdByLang || 'en')
    }
  });
});

app.post("/api/appointment/reschedule", appointmentCandidateLimiter, async (req, res) => {
  const token = String(req.query.token || "").trim();
  const { startUtc } = req.body || {};

  if (!token) {
    return res.status(400).json({ error: "Missing appointment token" });
  }
  if (!startUtc || typeof startUtc !== "string") {
    return res.status(400).json({ error: "Missing startUtc" });
  }

  const settings = await getStoredSettings();
  if (!isValidFloridaSlot(startUtc, settings)) {
    return res.status(400).json({ error: "Selected slot does not match configured interview schedule rules." });
  }

  const appointment = await getAppointmentByToken(token);
  if (!appointment || appointment.status === 'cancelled') {
    return res.status(404).json({ error: "Appointment not found or has been cancelled." });
  }

  const allAppointments = await getStoredAppointments();
  const isTaken = allAppointments.some((a) => a.id !== appointment.id && a.status !== 'cancelled' && a.startUtc === startUtc);
  if (isTaken) {
    return res.status(409).json({ error: "This time slot is no longer available. Please select another slot." });
  }

  const duration = settings.slotDurationMinutes || 60;
  appointment.startUtc = startUtc;
  appointment.endUtc = new Date(new Date(startUtc).getTime() + duration * 60000).toISOString();
  appointment.status = 'confirmed';
  appointment.updatedAt = new Date().toISOString();
  await upsertAppointment(appointment);

  console.log(`[Appointments] Candidate ${appointment.candidateName} rescheduled appointment to ${appointment.startUtc}`);

  res.json({
    success: true,
    appointment: {
      id: appointment.id,
      candidateName: appointment.candidateName,
      startUtc: appointment.startUtc,
      endUtc: appointment.endUtc,
      status: appointment.status,
      label: formatFloridaDateTime(appointment.startUtc, appointment.createdByLang || 'en')
    }
  });
});


app.post("/api/admin/sessions/:id/live-interview/analyze", liveInterviewAnalyzeLimiter, async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { id } = req.params;
  const { audioData, mimeType, accumulatedTranscript, accumulatedBlockStatus, activeSuggestion, consentConfirmedAt, isFinal, uiLanguage = 'en' } = req.body;
  const effectiveLang = uiLanguage || 'en';
  const langName = effectiveLang === 'en' ? 'English' : 'Spanish';
  
  const session = await getSessionById(id);
  if (!session) return res.status(404).json({ error: "Session not found" });

  if (!session.secondInterviewGuide) {
    return res.status(400).json({ error: "No second interview guide exists for this session." });
  }

  // Handle final save or consent update without audio
  if (!audioData) {
    session.liveInterview = {
      ...(session.liveInterview || { blockStatus: {}, suggestions: [], transcript: '' }),
      consentConfirmedAt: consentConfirmedAt || session.liveInterview?.consentConfirmedAt,
      transcript: accumulatedTranscript !== undefined ? accumulatedTranscript : (session.liveInterview?.transcript || ''),
      blockStatus: accumulatedBlockStatus || session.liveInterview?.blockStatus || {},
      activeSuggestion: activeSuggestion !== undefined ? activeSuggestion : (session.liveInterview?.activeSuggestion || null),
      updatedAt: new Date().toISOString(),
      ...(isFinal ? { endedAt: new Date().toISOString() } : {})
    };
    if (session.liveInterview.consentConfirmedAt && !session.liveInterview.startedAt) {
      session.liveInterview.startedAt = new Date().toISOString();
    }
    await upsertSession(session);
    return res.json({ success: true, liveInterview: session.liveInterview });
  }

  try {
    const audioBuffer = Buffer.from(audioData.split(',')[1] || audioData, 'base64');
    const cleanMimeType = (mimeType || "audio/webm").split(";")[0].trim() || "audio/webm";
    
    const currentBlockStatus = session.liveInterview?.blockStatus || accumulatedBlockStatus || {};
    const priorTranscript = session.liveInterview?.transcript || accumulatedTranscript || '';
    const currentActiveSuggestion = activeSuggestion || session.liveInterview?.activeSuggestion || null;
    const currentRole = session.secondInterviewGuide?.forPosition || session.position || 'Barista';
    const guideQuestions: any[] = Array.isArray(session.secondInterviewGuide?.questions) ? session.secondInterviewGuide.questions : [];

    // Construct the prompt for Gemini
    const systemPrompt = `You are an AI assistant for a human interviewer conducting a live bilingual (English/Spanish) job interview.
You are receiving a short audio segment of the ongoing interview.
Your task is to transcribe the audio, map progress against the interview guide blocks, and manage the SINGLE STABLE ACTIVE QUESTION ("activeSuggestion") for the interviewer.

======================================================================
MANDATORY OUTPUT LANGUAGE — ABSOLUTE REQUIREMENT:
All analysis fields (evidence, reasoning, gaps, activeSuggestion.exactQuestion, activeSuggestion.text, suggestions.text, positionSuggestion.reason, and languageNote) MUST be written in ${langName} ONLY.
Even if the candidate or interviewer speaks Spanish, your analysis and questions MUST be in ${langName}. Do NOT mix languages.
======================================================================

Current Position being evaluated: "${currentRole}" (Candidate originally applied for: "${session.position || 'Barista'}").

IMPORTANT RULES:
1. This is ASSISTANCE for the human, NOT a final verdict. NEVER reject the candidate.
2. The order of the conversation may NOT follow the guide order. Map whatever is said to the relevant block(s).
3. The conversation may switch between English and Spanish frequently. Handle both natively.
4. Non-native speakers using formal/broken language is NOT a red flag by itself.
5. OUTPUT LANGUAGE — CRITICAL: Write EVERY analysis field — evidence, reasoning, gaps, activeSuggestion.exactQuestion, activeSuggestion.text, suggestions.text, positionSuggestion.reason, and languageNote — in ${langName} ONLY, no matter what language the candidate or interviewer speaks. Even if the entire interview is in Spanish, your analysis MUST be written in ${langName}. The ONLY field that keeps the original spoken language is transcriptSegment (never translate the transcript). Do not mix languages in the analysis fields.

Interview Guide Blocks:
${JSON.stringify(session.secondInterviewGuide.blocks.map((b: any) => {
  const blockQs = guideQuestions.filter((q: any) => q.block === b.id || (Array.isArray(b.questionIds) && b.questionIds.includes(q.id)));
  return {
    id: b.id,
    title: b.title,
    goal: b.goal,
    mustPass: b.mustPass,
    questions: blockQs.map((q: any) => q.text),
    listenFor: blockQs.flatMap((q: any) => Array.isArray(q.listenFor) ? q.listenFor : []),
    redFlags: blockQs.flatMap((q: any) => Array.isArray(q.redFlags) ? q.redFlags : [])
  };
}))}

Accumulated Block Status so far (probeAttempts and settled state):
${JSON.stringify(currentBlockStatus)}

CURRENT ACTIVE SUGGESTION IN EFFECT (STICKY):
${JSON.stringify(currentActiveSuggestion)}

Recent Full Transcript so far (verify what has already been asked to avoid repetitions):
${priorTranscript ? (priorTranscript.length > 3500 ? priorTranscript.slice(-3500) : priorTranscript) : '(Interview just started)'}

============================================================
CORE STABILITY & ACTIVE QUESTION RULES ("activeSuggestion"):
============================================================
The interviewer needs a STABLE ("sticky") question that DOES NOT flicker or change every few seconds.

1. BLOCK UPDATES CONTINUE EVERY SEGMENT:
   - Always evaluate audio, transcribe, and update blockUpdates (status, confidence, liveRating, evidence, reasoning, gaps, probeAttempts, settled) in EVERY segment based on whatever candidate and interviewer say.

2. ACTIVE SUGGESTION STABILITY (CRITICAL):
   - If there IS an existing activeSuggestion currently in effect:
     * Check the ongoing conversation and recent transcript carefully to see if the interviewer HAS ALREADY ASKED that question or addressed that topic.
     * Note: The interviewer may have asked it using their own conversational words, in English or Spanish; it does NOT need to be word-for-word identical.
     
     * CASE A: The interviewer has NOT asked or addressed this active question yet:
       -> YOU MUST KEEP AND RETURN THE EXACT SAME activeSuggestion without ANY changes! (Keep the identical exactQuestion, text, blockId, and attempt).
       -> DO NOT replace it with a different question, do not change wording, and do not switch blocks just because another segment has elapsed. The interviewer will ask it when it naturally fits their conversation flow.
     
     * CASE B: The interviewer HAS asked or addressed this active question:
       -> Evaluate the candidate's response to it:
          a) If the candidate's answer was insufficient or vague, and attempt < 2:
             - Formulate a NEW activeSuggestion: a distinct, more specific reformulation of the question for the SAME block, with attempt: 2.
             - Set probeAttempts: 2 on that block in blockUpdates.
          b) If the candidate answered satisfactorily (mark block status: "covered" with liveRating 3-5) OR if 2 attempts have now been exhausted (mark block settled: true with liveRating 1-2):
             - Advance to the NEXT pending priority block (mustPass: true first, not covered, not settled).
             - Formulate a NEW activeSuggestion for this new block with attempt: 1, exactQuestion in ${langName}, and set probeAttempts: 1 in blockUpdates.
             - If all blocks in the guide are now covered or settled, set activeSuggestion to null.

   - If there is NO activeSuggestion currently in effect (e.g. at the beginning of the interview):
     * Pick the top pending priority block (mustPass: true first, not covered, not settled).
     * Create the initial activeSuggestion with exactQuestion in ${langName}, blockId, attempt: 1, and in blockUpdates set probeAttempts: 1.

3. "suggestions" ARRAY:
   - Use the "suggestions" array ONLY for secondary warnings, red flags (isFlag: true), or language barrier alerts. Do not duplicate activeSuggestion here.

4. POSITION CHANGE SUGGESTION ("positionSuggestion"):
   - Assess whether the candidate is struggling with the MUST-PASS blocks of the current position ("${currentRole}"), but displays qualities or experience better suited for another role (options: 'Barista', 'Shift Leader', 'Store Manager').
   - If one or more must-pass blocks are clearly failing (settled with liveRating 1 or 2) and the candidate shows aptitude for another position (e.g., lacks supervisory skills for Store Manager but has great speed and customer attitude for Barista or Shift Leader), set "positionSuggestion": { "suggest": true, "position": "<another position>", "reason": "1-2 brief sentences in ${langName} explaining the recommendation" }.
   - If the candidate is performing adequately, blocks are not settled yet, or evidence is inconclusive, set "positionSuggestion": { "suggest": false, "position": "${currentRole}", "reason": "" }.
   - Do NOT suggest role changes prematurely or repetitively if the interview is just beginning.
   - For Barista candidates, remember that "Coffee Knowledge & Drink Recipes" / "Conocimiento técnico de café / recetas" is strictly a formative block (mustPass: false). Lack of prior technical knowledge in coffee is never a reason to suggest changing positions or failing a candidate, as Ellianos trains baristas from scratch.

Return a strict JSON object with this structure:
{
  "transcriptSegment": "Transcription of THIS audio segment exactly as spoken (do NOT translate; preserve the spoken English/Spanish mixture). Prefix with speaker if distinguishable (e.g. 'Interviewer: ...' or 'Candidate: ...').",
  "blockUpdates": {
    "block_id_here": {
      "status": "covered" | "partial" | "not_addressed",
      "confidence": number 0-100,
      "evidence": "Brief evidence from this or previous segments backing this status (in the UI language: ${langName})",
      "liveRating": "An integer from 1 to 5 reflecting the QUALITY of candidate responses in this block so far (1 = weak/concerning, 3 = acceptable, 5 = excellent). Use null if the block is not_addressed. Do NOT penalize for non-native language.",
      "reasoning": "Why this liveRating/status was assigned (1-2 sentences citing what the candidate said or failed to say, in the UI language: ${langName})",
      "gaps": "What is specifically missing to PASS this block, or what is failing (short list or 1-2 concrete sentences, in the UI language: ${langName}). If already well covered and passed, can be empty/null.",
      "probeAttempts": "Number (1 for first attempt, 2 for second attempt, or current count)",
      "settled": "boolean (true ONLY when closing block after 2 attempts or definitively finished)"
    }
  },
  "activeSuggestion": {
    "exactQuestion": "THE LITERAL READ-ALOUD QUESTION FOR THE INTERVIEWER TO ASK in the UI language: ${langName}",
    "text": "Brief contextual tip or objective in ${langName}",
    "blockId": "id_of_the_block",
    "attempt": 1 | 2
  } | null,
  "suggestions": [
    {
      "text": "Secondary alert or red flag in the UI language: ${langName}",
      "isFlag": boolean,
      "relatedBlockId": "optional_block_id"
    }
  ],
  "positionSuggestion": {
    "suggest": boolean,
    "position": "Barista" | "Shift Leader" | "Store Manager",
    "reason": "Brief reason in ${langName}"
  },
  "languageNote": "Optional note in the UI language (${langName}) if the candidate is struggling with English or only responding in Spanish to English questions."
}`;

    const response = await generateContentWithInfiniteResilience({
      contents: [
        {
          role: "user",
          parts: [
            { text: systemPrompt },
            {
              inlineData: {
                data: audioBuffer.toString("base64"),
                mimeType: cleanMimeType
              }
            }
          ]
        }
      ],
      config: {
        responseMimeType: "application/json",
      }
    });

    const rawText = response?.text || "";
    if (!rawText) {
      throw new Error("Empty response from Gemini");
    }

    const cleanedText = rawText.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    const aiResult = JSON.parse(cleanedText);

    // Re-read latest session state to avoid clobbering concurrent updates (e.g. endedAt from stopRecording)
    const latestSession = (await getSessionById(id)) || session;

    // Merge into session
    const prevLive = {
      ...latestSession.liveInterview,
      consentConfirmedAt: latestSession.liveInterview?.consentConfirmedAt || session.liveInterview?.consentConfirmedAt || consentConfirmedAt,
      startedAt: latestSession.liveInterview?.startedAt || session.liveInterview?.startedAt || new Date().toISOString(),
      endedAt: latestSession.liveInterview?.endedAt || session.liveInterview?.endedAt,
      transcript: accumulatedTranscript !== undefined ? accumulatedTranscript : (latestSession.liveInterview?.transcript || session.liveInterview?.transcript || ''),
      blockStatus: accumulatedBlockStatus || latestSession.liveInterview?.blockStatus || session.liveInterview?.blockStatus || {},
      suggestions: latestSession.liveInterview?.suggestions || session.liveInterview?.suggestions || []
    };

    const newTranscript = (prevLive.transcript ? prevLive.transcript + '\n\n' : '') + (aiResult.transcriptSegment || '');
    
    // Merge block updates with strict persistence of probeAttempts, settled, and frozen liveRating
    const newBlockStatus = { ...prevLive.blockStatus };
    for (const [blockId, updateRaw] of Object.entries(aiResult.blockUpdates || {})) {
      const update = updateRaw as any;
      const existing = newBlockStatus[blockId];
      
      if (!existing) {
        newBlockStatus[blockId] = {
          ...update,
          probeAttempts: typeof update.probeAttempts === 'number' ? Math.max(0, update.probeAttempts) : 0,
          settled: !!update.settled
        };
      } else {
        const wasSettled = !!existing.settled;
        const nowSettled = wasSettled || !!update.settled;
        const finalProbeAttempts = Math.max(existing.probeAttempts || 0, update.probeAttempts || 0);

        if (wasSettled) {
          // Once settled = true, preserve settled, probeAttempts cannot decrease, and liveRating is fixed permanently
          newBlockStatus[blockId] = {
            ...existing,
            settled: true,
            probeAttempts: finalProbeAttempts,
            evidence: update.evidence || existing.evidence,
            reasoning: update.reasoning || existing.reasoning
          };
        } else if (nowSettled) {
          // Block becomes settled on this update: freeze its definitive liveRating
          newBlockStatus[blockId] = {
            ...existing,
            ...update,
            settled: true,
            probeAttempts: finalProbeAttempts,
            liveRating: (update.liveRating !== undefined && update.liveRating !== null) ? update.liveRating : existing.liveRating
          };
        } else if (existing.status === 'covered' && update.status !== 'covered') {
          // Do not regress 'covered' status
          newBlockStatus[blockId] = {
            ...existing,
            confidence: Math.max(existing.confidence || 0, update.confidence || 0),
            evidence: update.evidence || existing.evidence,
            liveRating: (update.liveRating !== undefined && update.liveRating !== null) ? update.liveRating : existing.liveRating,
            reasoning: update.reasoning || existing.reasoning,
            gaps: update.gaps || existing.gaps,
            probeAttempts: finalProbeAttempts,
            settled: false
          };
        } else {
          newBlockStatus[blockId] = {
            ...existing,
            ...update,
            probeAttempts: finalProbeAttempts,
            settled: false,
            liveRating: (update.liveRating !== undefined && update.liveRating !== null) ? update.liveRating : existing.liveRating
          };
        }
      }
    }

    // Merge active suggestion cleanly
    let finalActiveSuggestion: any = prevLive.activeSuggestion || null;
    if (aiResult.activeSuggestion !== undefined) {
      if (aiResult.activeSuggestion && aiResult.activeSuggestion.exactQuestion && aiResult.activeSuggestion.blockId) {
        finalActiveSuggestion = {
          exactQuestion: String(aiResult.activeSuggestion.exactQuestion),
          text: aiResult.activeSuggestion.text ? String(aiResult.activeSuggestion.text) : undefined,
          blockId: String(aiResult.activeSuggestion.blockId),
          attempt: Number(aiResult.activeSuggestion.attempt) || 1
        };
      } else if (aiResult.activeSuggestion === null) {
        finalActiveSuggestion = null;
      }
    }

    // Process position switch suggestion
    let positionSuggestion: any = prevLive.positionSuggestion;
    if (aiResult.positionSuggestion && typeof aiResult.positionSuggestion === 'object') {
      const p = aiResult.positionSuggestion;
      if (p.suggest && ['Barista', 'Shift Leader', 'Store Manager'].includes(p.position) && p.position !== currentRole) {
        positionSuggestion = {
          suggest: true,
          position: p.position,
          reason: String(p.reason || '')
        };
      } else {
        positionSuggestion = {
          suggest: false,
          position: p.position || currentRole,
          reason: ''
        };
      }
    }

    session.liveInterview = {
      consentConfirmedAt: prevLive.consentConfirmedAt || consentConfirmedAt,
      startedAt: prevLive.startedAt,
      endedAt: prevLive.endedAt,
      transcript: newTranscript,
      blockStatus: newBlockStatus,
      activeSuggestion: finalActiveSuggestion,
      suggestions: (aiResult.suggestions || []).map((s: any) => ({
        text: s.text || '',
        isFlag: !!s.isFlag,
        relatedBlockId: s.relatedBlockId || undefined,
        exactQuestion: s.exactQuestion || undefined,
        attempt: typeof s.attempt === 'number' ? s.attempt : undefined
      })),
      positionSuggestion,
      finalEvaluation: prevLive.finalEvaluation,
      crossPositionEvaluations: prevLive.crossPositionEvaluations,
      languageNote: aiResult.languageNote,
      updatedAt: new Date().toISOString()
    };

    await upsertSession(latestSession.id ? { ...latestSession, liveInterview: session.liveInterview } : session);
    return res.json({ success: true, liveInterview: session.liveInterview, aiResult });

  } catch (error: any) {
    console.error("Error in live interview analysis:", error);
    res.status(500).json({ success: false, error: formatGeminiError(error, effectiveLang) });
  }
});

// Delete / reset live interview for a session
app.delete("/api/admin/sessions/:id/live-interview", async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { id } = req.params;
  const session = await getSessionById(id);
  if (!session) return res.status(404).json({ error: "Session not found" });

  session.liveInterview = null;
  await upsertSession(session);

  if (firestoreClient) {
    try {
      await firestoreClient.collection("interviews").doc(id).update({
        liveInterview: FieldValue.delete(),
      });
    } catch (e) {
      // Ignored if handled by merge set
    }
  }

  return res.json({ success: true });
});

// --- LIVE INTERVIEW PROBE QUESTIONS ---
app.post("/api/admin/sessions/:id/live-interview/probe-questions", liveInterviewProbeLimiter, async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { id } = req.params;
  const { blockId, uiLanguage = 'en' } = req.body;
  const effectiveLang = uiLanguage || 'en';
  const langName = effectiveLang === 'en' ? 'English' : 'Spanish';
  
  const session = await getSessionById(id);
  if (!session) return res.status(404).json({ error: "Session not found" });

  const block = session.secondInterviewGuide?.blocks?.find((b: any) => b.id === blockId);
  if (!block) return res.status(404).json({ error: "Block not found" });

  const blockStatus = session.liveInterview?.blockStatus?.[blockId] || {};
  const transcript = session.liveInterview?.transcript || "";

  try {
    const prompt = `You are a Senior Hiring & HR Director at Ellianos Coffee.
MANDATORY OUTPUT LANGUAGE: Write all probe questions strictly in ${langName} ONLY. Do NOT use any other language.

Generate 2 to 3 sharp, concrete follow-up probe questions in ${langName} for the interviewer to ask during this live interview for block "${block.title}" (Goal: ${block.goal}).
Current block status: ${blockStatus.status || 'not_covered'} (Rating: ${blockStatus.liveRating || 'N/A'}, gaps: ${blockStatus.gaps || 'none'}).
Live interview transcript so far:
${transcript || "No transcript yet."}

Requirements:
- The questions must be direct, operational, and non-confrontational.
- Written strictly in ${langName} ONLY.
- Return JSON: { "questions": ["Question 1", "Question 2", "Question 3"] }`;

    const response = await generateContentWithInfiniteResilience({
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        temperature: 0.3,
      },
    });

    const rawText = response?.text || "";
    const cleaned = rawText.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    const result = JSON.parse(cleaned);
    return res.json({ success: true, questions: Array.isArray(result.questions) ? result.questions : [] });
  } catch (err: any) {
    console.error("Error generating probe questions:", err);
    return res.status(500).json({ success: false, error: formatGeminiError(err, effectiveLang) });
  }
});

// --- LIVE INTERVIEW FINAL EVALUATION ---
app.post("/api/admin/sessions/:id/live-interview/final-evaluation", async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { id } = req.params;
  const { uiLanguage = 'en' } = req.body || {};
  const effectiveLang = uiLanguage || 'en';
  const langName = effectiveLang === 'en' ? 'English' : 'Spanish';

  const session = await getSessionById(id);
  if (!session) return res.status(404).json({ error: "Session not found" });

  const guide = session.secondInterviewGuide;
  if (!guide) {
    return res.status(400).json({
      success: false,
      error: effectiveLang === 'en'
        ? "Interview guide not found. Please generate the guide first."
        : "No se encontró la guía de entrevista. Por favor genera la guía primero."
    });
  }

  const transcript = session.liveInterview?.transcript || "";
  if (!transcript.trim()) {
    return res.status(400).json({
      success: false,
      error: effectiveLang === 'en'
        ? "No interview transcript found. A conversation must be recorded before evaluating."
        : "No se encontró transcripción de la entrevista. Se requiere haber grabado conversación para evaluar."
    });
  }

  const blockStatus = session.liveInterview?.blockStatus || {};
  const candidateName = session.candidateInfo?.name || (effectiveLang === 'en' ? "Candidate" : "Candidato");
  const position = session.position || "Barista";

  try {
    const prompt = `You are a Senior HR and Hiring Director at Ellianos Coffee conducting an in-depth, definitive final evaluation of candidate ${candidateName} for the ${position} position at our brand-new Lehigh Acres, FL location.

======================================================================
MANDATORY OUTPUT LANGUAGE — ABSOLUTE REQUIREMENT:
Write EVERY SINGLE text field in ${langName} ONLY:
- narrative
- strengths
- concerns
- bestFitPosition.reasoning
- claimedExperienceVerification.evidence
- inconsistenciesWithOnlineInterview
- confirmedAvailability (weekends, notes, earliestArrival, noticePeriodAndStartDate)
- blockSummary titles and notes
Even if parts of the transcript or the entire interview were spoken in the other language, your evaluation analysis MUST be 100% written in ${langName}. Do NOT mix languages.
======================================================================

You must analyze the ENTIRE transcript of the live interview, the interview guide blocks (including must-pass criteria, listen-for signals, red flags, and decision criteria), and the accumulated block status and live ratings.

COMPANY CONTEXT:
Ellianos Coffee operates 800 sq ft double-drive-thru kiosks with high customer speed ("Italian Quality at America's Pace"), tight physical spaces, 4-6 people per shift, early morning openings (from 4:30 AM), and opening in Lehigh Acres in October.

CANDIDATE & ROLE:
- Name: ${candidateName}
- Position: ${position}

INTERVIEW GUIDE BLOCKS:
${JSON.stringify((guide.blocks || []).map((b: any) => {
  const blockQs = (guide.questions || []).filter((q: any) => q.block === b.id || (Array.isArray(b.questionIds) && b.questionIds.includes(q.id)));
  return {
    id: b.id,
    title: b.title,
    goal: b.goal,
    mustPass: b.mustPass,
    listenFor: blockQs.flatMap((q: any) => Array.isArray(q.listenFor) ? q.listenFor : []),
    redFlags: blockQs.flatMap((q: any) => Array.isArray(q.redFlags) ? q.redFlags : [])
  };
}), null, 2)}

DECISION CRITERIA FROM GUIDE:
${JSON.stringify(guide.decision || {}, null, 2)}

ACCUMULATED BLOCK STATUS & LIVE RATINGS:
${JSON.stringify(blockStatus, null, 2)}

PREVIOUS ONLINE INTERVIEW CONTEXT & CANDIDATE STATEMENTS:
${session.evaluation ? `EVALUATION FROM ONLINE INTERVIEW:\n${session.evaluation}\n` : ''}
${Array.isArray(session.messages) && session.messages.length > 0 ? `ONLINE CHAT EXCERPTS / CANDIDATE CLAIMS:\n${session.messages.map((m: any) => `[${(m.role || 'USER').toUpperCase()}]: ${m.parts?.[0]?.text || ''}`).join('\n\n')}\n` : ''}

FULL LIVE INTERVIEW TRANSCRIPT:
${transcript}

CRITICAL RULES & GUIDELINES:
1. OUTPUT LANGUAGE — ABSOLUTE MANDATE:
   Write EVERY SINGLE text field (strengths, concerns, narrative, blockSummary notes and titles, evidence, inconsistencies, confirmedAvailability notes) in ${langName} ONLY.
   Even if parts of the transcript or the entire interview were spoken in the other language, your evaluation analysis MUST be written in ${langName}.
2. HUMAN ASSISTANCE NOTICE:
   This evaluation is an ASSISTANCE tool for human hiring decision-makers. It is NOT an automatic binding verdict.
3. LANGUAGE FAIRNESS:
   NEVER penalize the candidate simply for being a non-native speaker, speaking broken English, having an accent, or speaking Spanish. Evaluate strictly on their demonstrated operational competence, customer service attitude, availability, teamwork, honesty, and reliability.
4. EVIDENCE-BASED:
   Base all strengths and concerns directly on concrete statements or actions from the transcript. Cite or quote key parts of the transcript where relevant.
5. RECOMMENDATION:
   Must be strictly one of: "Hire" | "Second Interview" | "Do Not Hire".
   - "Hire": Meets or exceeds core requirements, passes all Must-Pass blocks, demonstrated good attitude, availability, and teamwork.
   - "Second Interview": Intermediate performance, promising candidate but with specific doubts, or needs a follow-up conversation with higher management.
   - "Do Not Hire": Failed one or more critical Must-Pass blocks (e.g. unresolvable schedule conflict, serious operational red flags, severe lack of honesty or hostility).
6. OVERALL RATING:
   An integer from 1 to 5:
   - 1: Deficient / Unsatisfactory
   - 2: Below Expectations / High Risk
   - 3: Meets Expectations / Acceptable
   - 4: Exceeds Expectations / Strong Candidate
   - 5: Outstanding / Exceptional Candidate
7. BEST-FIT POSITION SUGGESTION:
   Consider the three positions at Ellianos Coffee ("Barista" | "Shift Leader" | "Store Manager") and, based on the transcript and demonstrated capabilities, indicate which position fits the candidate best (can match or differ from applied position of "${position}") and explain why, citing evidence from the transcript in ${langName}.
8. CLAIMED EXPERIENCE VERIFICATION (CRITICAL FOR LIVE INTERVIEW):
   Compare what the candidate claimed in their initial online application/interview (roles, tenure, tasks with commercial espresso machines, steaming milk, pulling shots, drive-thru speed) against what they actually demonstrated live:
   - "claimedExperienceVerification":
     * status: "VERIFIED" | "PARTIALLY_VERIFIED" | "NOT_VERIFIED"
       - "VERIFIED": The candidate demonstrated genuine, accurate, and fluent knowledge/practical recall of what they claimed.
       - "PARTIALLY_VERIFIED": The candidate showed some familiarity, but had noticeable gaps, overstatements, or could only partially confirm what was claimed.
       - "NOT_VERIFIED": The candidate could not demonstrate the claimed experience, gave contradictory/evasive responses, or showed no real familiarity with what they had claimed online. (Note: If the candidate declared NO prior experience from the start, classify as "VERIFIED" with evidence stating they honestly confirmed no prior experience and demonstrated willingness to learn).
     * evidence: Detailed explanation in ${langName} citing concrete statements from the live interview compared to the online claims.
   - "inconsistenciesWithOnlineInterview":
     * An array of strings in ${langName} listing any specific discrepancies or contradictions between what was declared in the first online interview and what happened in the live interview (e.g. claimed 2 years on commercial espresso but could not describe steaming milk or shot timing; claimed open availability online but cited restricted hours in person). If there are NO discrepancies, return an empty array [].
9. CONFIRMED GRANULAR AVAILABILITY (CRITICAL OPERATIONAL FIT):
   Synthesize the candidate's confirmed operational availability verified during the live interview:
   - "confirmedAvailability":
     * openingShifts: "YES" | "NO" | "CONDITIONAL" (can they reliably cover early morning ~5:00–5:30 AM opening shifts?)
     * closingShifts: "YES" | "NO" | "CONDITIONAL" (can they reliably cover store closing shifts?)
     * weekends: Text in ${langName} detailing their confirmed weekend availability (e.g. "Sábados y Domingos completos", "Solo mañanas", "No disponible fines de semana")
     * holidays: "YES" | "NO" | "CONDITIONAL" (available on high-volume holiday shifts?)
     * hoursPerWeek: Text in ${langName} with their target weekly hours (e.g. "30-35 horas/semana")
     * earliestArrival: Text in ${langName} with earliest arrival time across days (e.g. "5:00 AM de lunes a viernes, 6:00 AM fines de semana")
     * noticePeriodAndStartDate: Text in ${langName} with required notice period and earliest start date (e.g. "Disponible de inmediato / Sin preaviso" or "2 semanas de preaviso")
     * notes: Summary notes in ${langName} highlighting any specific schedule constraints, transportation reliability, or changes compared to what they claimed in their online interview.

Return a strict JSON object with this exact structure:
{
  "overallRating": 1 | 2 | 3 | 4 | 5,
  "recommendation": "Hire" | "Second Interview" | "Do Not Hire",
  "strengths": [
    "Concrete strength citing specific transcript evidence in ${langName}",
    "..."
  ],
  "concerns": [
    "Concrete concern or risk area citing evidence or gaps from transcript in ${langName}",
    "..."
  ],
  "blockSummary": [
    {
      "blockId": "id_of_block",
      "title": "Block title in ${langName}",
      "rating": 1 | 2 | 3 | 4 | 5 | null,
      "passed": true | false,
      "notes": "1-2 concise sentences summarizing the candidate's performance on this block in ${langName}"
    }
  ],
  "narrative": "1-2 comprehensive executive summary paragraphs in ${langName} providing an overarching assessment of the candidate, their cultural and operational fit for Ellianos Coffee, and the rationale behind the recommendation.",
  "bestFitPosition": {
    "position": "Barista" | "Shift Leader" | "Store Manager",
    "reasoning": "Clear explanation in ${langName} citing evidence from the transcript as to why this position is their optimal operational and cultural fit."
  },
  "claimedExperienceVerification": {
    "status": "VERIFIED" | "PARTIALLY_VERIFIED" | "NOT_VERIFIED",
    "evidence": "Detailed comparison of what they demonstrated live vs what was declared online in ${langName}"
  },
  "inconsistenciesWithOnlineInterview": [
    "Discrepancy 1 in ${langName}"
  ],
  "confirmedAvailability": {
    "openingShifts": "YES" | "NO" | "CONDITIONAL",
    "closingShifts": "YES" | "NO" | "CONDITIONAL",
    "weekends": "Exact weekend availability in ${langName}",
    "holidays": "YES" | "NO" | "CONDITIONAL",
    "hoursPerWeek": "Desired weekly hours in ${langName}",
    "earliestArrival": "Earliest arrival time in ${langName}",
    "noticePeriodAndStartDate": "Notice period and start date in ${langName}",
    "notes": "Granular operational availability observations in ${langName}"
  }
}`;

    const response = await generateContentWithInfiniteResilience({
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        temperature: 0.2,
      },
      timeoutMs: 40000,
    });

    const rawText = response?.text || "";
    if (!rawText) throw new Error("Empty response from Gemini");

    const cleanedText = rawText.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    const aiResult = JSON.parse(cleanedText);

    let bestFitPosition: any = undefined;
    if (aiResult.bestFitPosition && typeof aiResult.bestFitPosition === 'object') {
      const validPositions = ['Barista', 'Shift Leader', 'Store Manager'];
      const pos = validPositions.includes(aiResult.bestFitPosition.position)
        ? aiResult.bestFitPosition.position
        : (validPositions.includes(position) ? position : 'Barista');
      bestFitPosition = {
        position: pos,
        reasoning: String(aiResult.bestFitPosition.reasoning || '')
      };
    }

    let claimedExperienceVerification: any = undefined;
    if (aiResult.claimedExperienceVerification && typeof aiResult.claimedExperienceVerification === 'object') {
      const rawStatus = String(aiResult.claimedExperienceVerification.status || '').toUpperCase();
      const validStatus = ['VERIFIED', 'PARTIALLY_VERIFIED', 'NOT_VERIFIED'].includes(rawStatus)
        ? rawStatus
        : 'VERIFIED';
      claimedExperienceVerification = {
        status: validStatus,
        evidence: String(aiResult.claimedExperienceVerification.evidence || '')
      };
    }

    const inconsistenciesWithOnlineInterview = Array.isArray(aiResult.inconsistenciesWithOnlineInterview)
      ? aiResult.inconsistenciesWithOnlineInterview.map(String).filter((s: string) => s.trim().length > 0)
      : [];

    let confirmedAvailability: any = undefined;
    if (aiResult.confirmedAvailability && typeof aiResult.confirmedAvailability === 'object') {
      const normStatus = (val: any) => {
        const s = String(val || '').toUpperCase().trim();
        return ['YES', 'NO', 'CONDITIONAL'].includes(s) ? s : 'CONDITIONAL';
      };
      confirmedAvailability = {
        openingShifts: normStatus(aiResult.confirmedAvailability.openingShifts),
        closingShifts: normStatus(aiResult.confirmedAvailability.closingShifts),
        weekends: String(aiResult.confirmedAvailability.weekends || '').trim(),
        holidays: normStatus(aiResult.confirmedAvailability.holidays),
        hoursPerWeek: String(aiResult.confirmedAvailability.hoursPerWeek || '').trim(),
        earliestArrival: String(aiResult.confirmedAvailability.earliestArrival || '').trim(),
        noticePeriodAndStartDate: String(aiResult.confirmedAvailability.noticePeriodAndStartDate || '').trim(),
        notes: String(aiResult.confirmedAvailability.notes || '').trim()
      };
    }

    // Sanitize and validate final evaluation payload
    const finalEvaluation = {
      overallRating: Math.max(1, Math.min(5, Math.round(Number(aiResult.overallRating) || 3))),
      recommendation: (['Hire', 'Second Interview', 'Do Not Hire'].includes(aiResult.recommendation)
        ? aiResult.recommendation
        : 'Second Interview'),
      strengths: Array.isArray(aiResult.strengths) ? aiResult.strengths.map(String) : [],
      concerns: Array.isArray(aiResult.concerns) ? aiResult.concerns.map(String) : [],
      blockSummary: Array.isArray(aiResult.blockSummary)
        ? aiResult.blockSummary.map((b: any) => ({
            blockId: String(b.blockId || ''),
            title: String(b.title || ''),
            rating: typeof b.rating === 'number' && !isNaN(b.rating) ? Math.max(1, Math.min(5, Math.round(b.rating))) : null,
            passed: Boolean(b.passed),
            notes: String(b.notes || '')
          }))
        : (guide.blocks || []).map((b: any) => ({
            blockId: b.id,
            title: b.title,
            rating: blockStatus[b.id]?.liveRating || null,
            passed: blockStatus[b.id]?.status === 'covered' && (blockStatus[b.id]?.liveRating || 0) >= 3,
            notes: blockStatus[b.id]?.reasoning || ''
          })),
      narrative: String(aiResult.narrative || ''),
      bestFitPosition,
      claimedExperienceVerification,
      inconsistenciesWithOnlineInterview,
      confirmedAvailability,
      generatedAt: new Date().toISOString(),
      language: effectiveLang
    };

    // Store in session
    session.liveInterview = {
      ...(session.liveInterview || { blockStatus: {}, suggestions: [], transcript: '' }),
      finalEvaluation,
      updatedAt: new Date().toISOString()
    };

    await upsertSession(session);
    return res.json({ success: true, finalEvaluation });
  } catch (err: any) {
    console.error("[LiveInterviewFinalEval] Error generating evaluation:", err);
    return res.status(500).json({
      success: false,
      error: formatGeminiError(err, effectiveLang)
    });
  }
});

// Cross-position evaluation endpoint
app.post("/api/admin/sessions/:id/live-interview/evaluate-for-position", liveInterviewCrossEvalLimiter, async (req, res) => {
  const authHeader = req.headers["x-admin-passcode"] as string | undefined;
  if (!verifyAdminAccess(authHeader, res)) return;

  const { id } = req.params;
  const { targetPosition, uiLanguage = 'en' } = req.body || {};
  const effectiveLang = uiLanguage || 'en';

  const validPositions = ['Barista', 'Shift Leader', 'Store Manager'];
  if (!targetPosition || !validPositions.includes(targetPosition)) {
    return res.status(400).json({
      success: false,
      error: effectiveLang === 'en'
        ? "Invalid target position. Must be Barista, Shift Leader, or Store Manager."
        : "Posición inválida. Debe ser Barista, Shift Leader o Store Manager."
    });
  }

  const langName = effectiveLang === 'en' ? 'English' : 'Spanish';

  try {
    const session = await getSessionById(id);
    if (!session) {
      return res.status(404).json({
        success: false,
        error: effectiveLang === 'en' ? "Session not found" : "Sesión no encontrada"
      });
    }

    const transcript = session.liveInterview?.transcript?.trim();
    if (!transcript) {
      return res.status(400).json({
        success: false,
        error: effectiveLang === 'en'
          ? "No interview transcript found. A conversation must be recorded before evaluating."
          : "No se encontró transcripción de la entrevista. Se requiere haber grabado conversación para evaluar."
      });
    }

    const candidateName = session.candidateInfo?.name || (effectiveLang === 'en' ? "Candidate" : "Candidato");
    const appliedPosition = session.position || "Barista";

    let targetRoleProfile = "";
    if (targetPosition === 'Barista') {
      targetRoleProfile = `
ROLE PROFILE: BARISTA (Drive-thru speed, beverage craft, customer connection)
- Core demands: high energy, positive attitude, multitasking in fast-paced drive-thru windows, espresso/smoothie speed, coachability, physical stamina, friendly guest hospitality.
- Evaluation focus: Can they thrive under peak speed, follow drink quality recipes, keep clean workstations, and deliver warm guest hospitality under pressure?`;
    } else if (targetPosition === 'Shift Leader') {
      targetRoleProfile = `
ROLE PROFILE: SHIFT LEADER (Floor leadership, speed of service, cash and shift control)
- Core demands: active shift leadership, coaching baristas in real-time, resolving customer & order hiccups calmly, opening/closing procedures, cash drawer management, maintaining drive-thru timer standards.
- Evaluation focus: Do they exhibit maturity, proactive problem solving, ability to direct and support teammates without panic, and reliability with keys/cash?`;
    } else {
      targetRoleProfile = `
ROLE PROFILE: STORE MANAGER (Full P&L, store operations, staffing, inventory & culture)
- Core demands: end-to-end kiosk ownership, managing labor cost and schedules, food/dairy inventory & waste control, hiring, training, brand compliance, and driving guest loyalty & sales growth.
- Evaluation focus: Do they demonstrate business acumen, accountability, team development capability, operational discipline, and long-term commitment to Ellianos standards?`;
    }

    const prompt = `You are the Senior Talent & Operations Director at Ellianos Coffee (Lehigh Acres, FL drive-thru kiosk franchise).

======================================================================
MANDATORY OUTPUT LANGUAGE — ABSOLUTE REQUIREMENT:
Write EVERY SINGLE text field (strengths, concerns, narrative) in ${langName} ONLY.
Even if parts of the transcript or the entire interview were spoken in the other language, your evaluation analysis MUST be 100% written in ${langName}. Do NOT mix languages.
======================================================================

Conduct a CROSS-POSITION EVALUATION of this candidate specifically for the role of "${targetPosition}".
The candidate originally applied for "${appliedPosition}". You are evaluating their suitability and readiness IF HIRED AS A "${targetPosition}".

CANDIDATE & ROLES:
- Candidate Name: ${candidateName}
- Originally Applied Position: ${appliedPosition}
- TARGET EVALUATED POSITION: ${targetPosition}

${targetRoleProfile}

FULL LIVE INTERVIEW TRANSCRIPT:
${transcript}

CRITICAL RULES & GUIDELINES:
1. OUTPUT LANGUAGE — ABSOLUTE MANDATE:
   Write EVERY SINGLE text field (strengths, concerns, narrative) in ${langName} ONLY.
   Even if parts of the transcript or the entire interview were spoken in the other language, your evaluation analysis MUST be written in ${langName}.
2. HUMAN ASSISTANCE NOTICE:
   This evaluation is an ASSISTANCE tool for human hiring decision-makers. It is NOT an automatic binding verdict.
3. LANGUAGE FAIRNESS:
   NEVER penalize the candidate simply for being a non-native speaker, speaking broken English, having an accent, or speaking Spanish. Evaluate strictly on their demonstrated competencies, attitude, reliability, and readiness for "${targetPosition}".
4. EVIDENCE-BASED:
   Base all strengths, concerns, and overall verdict directly on concrete statements or actions from the transcript.
5. RECOMMENDATION FOR THIS TARGET ROLE:
   Strictly one of: "Hire" | "Second Interview" | "Do Not Hire".
   - "Hire": Strong fit for ${targetPosition}, demonstrating the necessary skills, attitude, and maturity.
   - "Second Interview": Potential fit, but with specific reservations or needs a follow-up conversation tailored to ${targetPosition}.
   - "Do Not Hire": Poor fit for ${targetPosition} (e.g. lacks required maturity, leadership for management, or pace/availability for barista).
6. OVERALL RATING FOR THIS TARGET ROLE:
   An integer from 1 to 5:
   - 1: Deficient / Unsuited for ${targetPosition}
   - 2: Below Expectations / High Risk for ${targetPosition}
   - 3: Meets Expectations / Feasible for ${targetPosition}
   - 4: Exceeds Expectations / Strong Fit for ${targetPosition}
   - 5: Outstanding / Exceptional Fit for ${targetPosition}

Return a strict JSON object with this exact structure:
{
  "overallRating": 1 | 2 | 3 | 4 | 5,
  "recommendation": "Hire" | "Second Interview" | "Do Not Hire",
  "strengths": [
    "Concrete strength citing specific transcript evidence in ${langName} relevant to ${targetPosition}",
    "..."
  ],
  "concerns": [
    "Concrete concern or risk area citing evidence or gaps from transcript in ${langName} relevant to ${targetPosition}",
    "..."
  ],
  "narrative": "1-2 comprehensive paragraphs in ${langName} assessing how well this candidate would perform specifically as a ${targetPosition} at Ellianos Coffee compared to their applied role of ${appliedPosition}, explaining the rationale."
}`;

    const response = await generateContentWithInfiniteResilience({
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        temperature: 0.2,
      },
      timeoutMs: 40000,
    });

    const rawText = response?.text || "";
    if (!rawText) throw new Error("Empty response from Gemini");

    const cleanedText = rawText.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    const aiResult = JSON.parse(cleanedText);

    const evaluation = {
      targetPosition,
      overallRating: Math.max(1, Math.min(5, Math.round(Number(aiResult.overallRating) || 3))),
      recommendation: (['Hire', 'Second Interview', 'Do Not Hire'].includes(aiResult.recommendation)
        ? aiResult.recommendation
        : 'Second Interview'),
      strengths: Array.isArray(aiResult.strengths) ? aiResult.strengths.map(String) : [],
      concerns: Array.isArray(aiResult.concerns) ? aiResult.concerns.map(String) : [],
      blockSummary: [],
      narrative: String(aiResult.narrative || ''),
      generatedAt: new Date().toISOString(),
      language: effectiveLang
    };

    session.liveInterview = {
      ...(session.liveInterview || { blockStatus: {}, suggestions: [], transcript: '' }),
      crossPositionEvaluations: {
        ...(session.liveInterview?.crossPositionEvaluations || {}),
        [targetPosition]: evaluation
      },
      updatedAt: new Date().toISOString()
    };

    await upsertSession(session);
    return res.json({ success: true, evaluation });
  } catch (err: any) {
    console.error("[LiveInterviewCrossEval] Error evaluating for position:", err);
    return res.status(500).json({
      success: false,
      error: formatGeminiError(err, effectiveLang)
    });
  }
});

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
