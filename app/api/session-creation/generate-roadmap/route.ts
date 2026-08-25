import { NextRequest, NextResponse } from "next/server";
import { createServerSupabaseClient } from "@/lib/supabase/server";

export const maxDuration = 60;

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

function extractSubject(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  // Extract topic from "i want to learn about X", "learn X", "study X" etc.
  const patterns = [
    /^i'?m?\s+(?:trying\s+to\s+)?(?:want\s+to\s+)?(?:learn|study|understand|master|know)\s+(?:about\s+|how\s+)?(.+)$/i,
    /^i\s+(?:want\s+to\s+)?(?:learn|study)\s+(.+)$/i,
  ];
  for (const p of patterns) {
    const m = trimmed.match(p);
    if (m) return m[1].trim();
  }
  return trimmed;
}

export async function POST(req: NextRequest) {
  const supabase = await createServerSupabaseClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { subject: rawSubject, mode, difficulty, duration, objectives: rawObjectives } = await req.json();

  if (!GEMINI_API_KEY) {
    return NextResponse.json(
      { error: "Missing GEMINI_API_KEY" },
      { status: 500 }
    );
  }

  // Clean subject for prompt — extract real topic from sentence input
  const cleanSubj = extractSubject(rawSubject || "");
  const subject = cleanSubj || rawSubject || "this topic";
  const objectives = [rawObjectives, rawSubject !== subject ? rawSubject : ""].filter(Boolean).join(". ") || "General mastery";

  const prompt = `You are an AI learning path designer. Generate a structured learning roadmap for "${subject}".

Configuration:
- Objectives: ${objectives}

CRITICAL: Create modules that are SPECIFIC to "${subject}" and the objectives above. Module names MUST be concrete and directly about the topic — NOT generic like "Fundamentals of X" or "Intermediate X".

Return a JSON object with:
- "title": a concise, specific session name (e.g. "Python Fundamentals for Data Science" or "Mastering Calculus: Derivatives & Integrals") — NOT generic like "Physics Study Session"
- "modules": a JSON array of 4-6 modules. Each module must have:
- "title": short, SPECIFIC module name directly about ${subject}
- "status": one of "completed", "current", or "locked". The first 1-2 should be "completed", the next "current", the rest "locked"
- "description": 1 short sentence
- "learning_objectives": string of 3-5 objectives separated by newlines
- "key_concepts": string of key terms separated by commas
- "lessons": array of 2-4 lessons, each with:
  - "title": lesson name
  - "description": 1 sentence
  - "duration_minutes": 10-30
  - "key_topics": array of 2-4 specific topics

Return ONLY the JSON object, no markdown, no explanation.`;

  try {
    const result = await generateRoadmapWithRetry(prompt, subject, objectives);
    return NextResponse.json(result);
  } catch (err) {
    console.error("Roadmap generation failed after retries:", err);
    return NextResponse.json(
      {
        error:
          "We couldn't generate your personalized roadmap right now. Please try again — your session was not created.",
      },
      { status: 502 }
    );
  }
}

async function generateRoadmapWithRetry(
  prompt: string,
  subject: string,
  objectives: string,
  maxAttempts = 3
): Promise<{ title: string; modules: unknown[] }> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const generated = await callGemini(prompt);
      return { title: generated.title || `${subject} Roadmap`, modules: generated.modules };
    } catch (err) {
      lastErr = err;
      console.warn(`Roadmap attempt ${attempt}/${maxAttempts} failed:`, err);
    }
  }
  throw lastErr ?? new Error("All roadmap generation attempts failed");
}

async function callGemini(prompt: string): Promise<{ title: string; modules: unknown[] }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.7,
            maxOutputTokens: 4096,
            responseMimeType: "application/json",
          },
        }),
      }
    );

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Gemini HTTP ${res.status}: ${body.slice(0, 300)}`);
    }

    const data = await res.json();
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text || "";

    const cleaned = text.replace(/```(?:json)?\s*/g, "").trim();
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new Error("No JSON in Gemini response: " + text.slice(0, 500));
    }

    const parsed = JSON.parse(jsonMatch[0]);
    const modules = Array.isArray(parsed.modules) ? parsed.modules : Array.isArray(parsed) ? parsed : null;
    if (!modules || modules.length === 0) {
      throw new Error("Gemini returned no modules");
    }
    return { title: parsed.title || "", modules };
  } finally {
    clearTimeout(timeout);
  }
}