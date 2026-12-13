import type { KnowledgeEntry } from './knowledgeBase';
import curriculumData from './udemyCurriculum.json';
import contentMapData from './knowledgeV2Content.json';

export type SourceTag = 'CKA Simulator' | 'Udemy' | 'KodeKloud';

export interface MatchedLesson {
  id: string;
  sectionTitle: string;
  title: string;
  duration: string;
  kodekloudUrl: string | null;
  markdown: string | null;
}

interface CurriculumSection {
  id: string;
  title: string;
  items: Array<{
    id: string;
    title: string;
    completed: boolean;
    duration: string;
    kodekloud: { section: string; title: string; url: string } | null;
  }>;
}

const SECTIONS = curriculumData as CurriculumSection[];
const CONTENT_MAP = contentMapData as Record<string, string>;

const STOP_WORDS = new Set([
  'and', 'the', 'for', 'with', 'from', 'into', 'using', 'basics', 'basic',
  'lab', 'labs', 'create', 'configure', 'check', 'kubernetes', 'k8s', 'cka',
  'pod', 'pods', 'cluster', 'node', 'nodes', 'practice', 'test', 'section',
]);

function extractKeywords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
}

export function getMatchedLessonsForArticle(article: KnowledgeEntry): {
  lessons: MatchedLesson[];
  sources: SourceTag[];
} {
  const keywords = new Set([
    ...extractKeywords(article.title),
    ...extractKeywords(article.domain ?? ''),
  ]);

  const scored: Array<{ score: number; lesson: MatchedLesson }> = [];

  for (const sec of SECTIONS) {
    for (const item of sec.items) {
      const itemWords = extractKeywords(`${sec.title} ${item.title} ${item.kodekloud?.title ?? ''}`);
      let score = 0;
      for (const w of itemWords) {
        if (keywords.has(w)) score++;
      }
      if (score >= 2) {
        const url = item.kodekloud?.url ?? null;
        scored.push({
          score,
          lesson: {
            id: item.id,
            sectionTitle: sec.title,
            title: item.title,
            duration: item.duration,
            kodekloudUrl: url,
            markdown: url ? CONTENT_MAP[url] ?? null : null,
          },
        });
      }
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const lessons = scored.slice(0, 5).map((s) => s.lesson);

  const sources: SourceTag[] = ['CKA Simulator'];
  if (lessons.length > 0) {
    sources.push('Udemy');
    if (lessons.some((l) => l.kodekloudUrl)) {
      sources.push('KodeKloud');
    }
  }

  return { lessons, sources };
}
