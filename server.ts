import 'dotenv/config';
import express, { Request, Response } from 'express';
import path from 'node:path';
import fs from 'node:fs';
import {
  getProgressSnapshot,
  saveLessonProgress,
  saveGrammarMastery,
  recordMistake,
  resolveMistake,
  saveQuizAttempt,
  getTutorMessages,
  appendTutorMessage,
  clearTutorMessages,
} from './server/db.js';
import { askTutor, isAnyAiConfigured } from './server/gemini.js';

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(express.json({ limit: '1mb' }));

// Health check
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ ok: true, aiConfigured: isAnyAiConfigured() });
});

// Progress snapshot
app.get('/api/progress', (_req: Request, res: Response) => {
  try {
    res.json(getProgressSnapshot());
  } catch (err) {
    console.error('Failed to read progress:', err);
    res.status(500).json({ error: 'تعذر قراءة بيانات التقدم من قاعدة البيانات.' });
  }
});

// Update lesson progress
app.post('/api/progress/lesson', (req: Request, res: Response) => {
  try {
    const { lessonId, currentStep, completed } = req.body ?? {};
    if (typeof lessonId !== 'string' || !lessonId.trim()) {
      res.status(400).json({ error: 'معرف الدرس غير صالح.' });
      return;
    }
    const stepNum = typeof currentStep === 'number' && Number.isFinite(currentStep) ? Math.max(0, Math.floor(currentStep)) : 0;
    saveLessonProgress(lessonId.trim(), stepNum, Boolean(completed));
    res.json(getProgressSnapshot());
  } catch (err) {
    console.error('Failed to save lesson progress:', err);
    res.status(500).json({ error: 'تعذر حفظ تقدم الدرس.' });
  }
});

// Update grammar mastery
app.post('/api/progress/grammar', (req: Request, res: Response) => {
  try {
    const { grammarId, score, total, mastered, skipped } = req.body ?? {};
    if (typeof grammarId !== 'string' || !grammarId.trim()) {
      res.status(400).json({ error: 'معرف القاعدة غير صالح.' });
      return;
    }
    const s = typeof score === 'number' && Number.isFinite(score) ? Math.max(0, Math.floor(score)) : 0;
    const t = typeof total === 'number' && Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0;
    saveGrammarMastery(grammarId.trim(), s, t, Boolean(mastered), Boolean(skipped));
    res.json(getProgressSnapshot());
  } catch (err) {
    console.error('Failed to save grammar mastery:', err);
    res.status(500).json({ error: 'تعذر حفظ مستوى القاعدة.' });
  }
});

// Record or resolve a single question mistake
app.post('/api/mistakes', (req: Request, res: Response) => {
  try {
    const { questionId, topic, wrongAnswer, resolved } = req.body ?? {};
    if (typeof questionId !== 'string' || !questionId.trim()) {
      res.status(400).json({ error: 'معرف السؤال غير صالح.' });
      return;
    }
    if (resolved) {
      resolveMistake(questionId.trim());
    } else {
      recordMistake(
        questionId.trim(),
        typeof topic === 'string' && topic.trim() ? topic.trim() : 'عام',
        typeof wrongAnswer === 'string' ? wrongAnswer : ''
      );
    }
    res.json(getProgressSnapshot());
  } catch (err) {
    console.error('Failed to update mistake:', err);
    res.status(500).json({ error: 'تعذر تحديث قائمة الأخطاء.' });
  }
});

// Save quiz attempt
app.post('/api/quiz-attempts', (req: Request, res: Response) => {
  try {
    const { quizId, quizTitle, score, total, weakTopics, wrongItems, correctIds } = req.body ?? {};
    if (typeof quizId !== 'string' || typeof quizTitle !== 'string') {
      res.status(400).json({ error: 'بيانات الاختبار غير مكتملة.' });
      return;
    }
    const safeScore = typeof score === 'number' && Number.isFinite(score) ? Math.max(0, Math.floor(score)) : 0;
    const safeTotal = typeof total === 'number' && Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0;
    const safeWeak = Array.isArray(weakTopics) ? weakTopics.filter((x) => typeof x === 'string') : [];
    const safeWrong = Array.isArray(wrongItems)
      ? wrongItems.filter(
          (x) => x && typeof x.questionId === 'string' && typeof x.topic === 'string'
        )
      : [];
    const safeCorrect = Array.isArray(correctIds) ? correctIds.filter((x) => typeof x === 'string') : [];

    saveQuizAttempt(quizId, quizTitle, safeScore, safeTotal, safeWeak, safeWrong, safeCorrect);
    res.json(getProgressSnapshot());
  } catch (err) {
    console.error('Failed to save quiz attempt:', err);
    res.status(500).json({ error: 'تعذر حفظ نتيجة الاختبار.' });
  }
});

// Tutor chat history
app.get('/api/tutor/history', (req: Request, res: Response) => {
  try {
    const contextKey = typeof req.query.contextKey === 'string' ? req.query.contextKey.slice(0, 100) : 'general';
    res.json({ messages: getTutorMessages(contextKey) });
  } catch (err) {
    console.error('Failed to fetch tutor history:', err);
    res.status(500).json({ error: 'تعذر تحميل سجل المحادثة.' });
  }
});

app.delete('/api/tutor/history', (req: Request, res: Response) => {
  try {
    const contextKey = typeof req.query.contextKey === 'string' ? req.query.contextKey.slice(0, 100) : 'general';
    clearTutorMessages(contextKey);
    res.json({ ok: true });
  } catch (err) {
    console.error('Failed to clear tutor history:', err);
    res.status(500).json({ error: 'تعذر مسح المحادثة.' });
  }
});

// AI Tutor endpoint
app.post('/api/tutor', async (req: Request, res: Response) => {
  const { message, contextKey, lessonContext, mode } = req.body ?? {};
  if (typeof message !== 'string' || !message.trim()) {
    res.status(400).json({ error: 'الرجاء كتابة سؤالك أولاً.' });
    return;
  }
  const safeKey = typeof contextKey === 'string' && contextKey.trim() ? contextKey.trim().slice(0, 100) : 'general';
  const cleanMessage = message.trim().slice(0, 2000);

  try {
    const history = getTutorMessages(safeKey).map((m) => ({
      role: m.role,
      content: m.content,
    }));

    const reply = await askTutor({
      message: cleanMessage,
      history,
      lessonContext: typeof lessonContext === 'string' ? lessonContext.slice(0, 1500) : undefined,
      mode: ['explain', 'hint', 'simpler', 'practice', 'analyze'].includes(mode) ? mode : undefined,
    });

    appendTutorMessage(safeKey, 'user', cleanMessage);
    appendTutorMessage(safeKey, 'assistant', reply);

    res.json({ reply, messages: getTutorMessages(safeKey) });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('AI Tutor error:', msg);
    if (msg === 'MISSING_API_KEY' || msg.includes('API_KEY_INVALID') || msg.includes('PERMISSION_DENIED')) {
      res.status(503).json({
        error:
          'خدمة المدرس الذكي غير متصلة بأي مفتاح API حالياً. يرجى إعداد GEMINI_API_KEY أو GROQ_API_KEY أو OPENROUTER_API_KEY في لوحة الأسرار (Settings > Secrets).',
      });
      return;
    }
    if (msg.includes('RESOURCE_EXHAUSTED') || msg.includes('429')) {
      res.status(429).json({
        error: 'تم الوصول للحد المؤقت لاستخدام المدرس الذكي. يرجى المحاولة بعد قليل.',
      });
      return;
    }
    res.status(500).json({
      error: 'حدث خطأ أثناء التواصل مع المدرس الذكي. يرجى المحاولة مرة أخرى.',
    });
  }
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';
  const distDir = path.resolve(process.cwd(), 'dist');

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
