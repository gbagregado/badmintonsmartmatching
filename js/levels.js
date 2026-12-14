/**
 * Levels — shared by the queue manager and the player app.
 *
 * Players can give their level three ways, so nobody is stuck because they
 * don't know the letter codes:
 *   1. letters   — they know it (G … A+)
 *   2. category  — Beginner / Intermediate / Advanced, with plain descriptions
 *   3. quiz      — a few questions about how they play → a suggested letter
 * The queue master confirms or adjusts it after approval (source 'qm').
 */
const Levels = (() => {
  // Lowest → highest
  const ORDER = ['G', 'F', 'F+', 'E', 'E+', 'D', 'D+', 'C', 'C+', 'B', 'B+', 'A', 'A+'];

  const CATEGORIES = [
    {
      id: 'beginner', label: 'Beginner', letters: ['G', 'F', 'F+', 'E'], suggested: 'F',
      description: 'New to the game or still learning the basic strokes, serving and the rules.',
    },
    {
      id: 'intermediate', label: 'Intermediate', letters: ['E+', 'D', 'D+', 'C', 'C+'], suggested: 'D+',
      description: 'You play full games regularly, can rally from the back of the court and know doubles positioning.',
    },
    {
      id: 'advanced', label: 'Advanced', letters: ['B', 'B+', 'A', 'A+'], suggested: 'B+',
      description: 'Strong, consistent smashes, drops and net play; you play club leagues or tournaments.',
    },
  ];

  const SOURCES = {
    letters: 'chose their letter level',
    category: 'picked a category',
    quiz: 'from the level quiz',
    qm: 'set by the queue master',
  };

  // Each answer scores 0–3. Plain words, no jargon players might not know.
  const QUIZ = [
    {
      id: 'years', question: 'How long have you been playing badminton?',
      answers: ['Less than 6 months', '6 months – 2 years', '2 – 5 years', 'More than 5 years'],
    },
    {
      id: 'often', question: 'How often do you play?',
      answers: ['Once in a while', '1–2 times a month', 'Every week', '3 or more times a week'],
    },
    {
      id: 'clear', question: 'Can you hit the shuttle from the back of your court to the back of theirs?',
      answers: ['Not yet', 'Sometimes', 'Most of the time', 'Always, and I can aim it'],
    },
    {
      id: 'shots', question: 'Which shots can you play on purpose?',
      answers: [
        'Still learning the basic shots',
        'Basic shots and a smash, not always consistent',
        'Smash, drop shot and net shots, quite consistently',
        'All of those, plus deceptive shots and a strong defence',
      ],
    },
    {
      id: 'games', question: 'What kind of games do you usually play?',
      answers: [
        'Learning to rally and serve',
        'Friendly games for fun',
        'Full games where I know where to stand in doubles',
        'Leagues or tournaments',
      ],
    },
  ];

  const isLevel = l => ORDER.includes(l);
  const rank = l => ORDER.indexOf(l);

  function categoryOf(level) {
    return CATEGORIES.find(c => c.letters.includes(level)) || null;
  }

  /** Letter suggested for a category id (beginner / intermediate / advanced). */
  function fromCategory(id) {
    return CATEGORIES.find(c => c.id === id)?.suggested || 'D+';
  }

  /**
   * Suggested letter from quiz answers (array of 0–3, one per question;
   * unanswered questions count as the middle). Total 0–15 → G … A+.
   */
  function fromQuiz(answers) {
    const scores = QUIZ.map((_, i) => {
      const a = Number(answers?.[i]);
      return Number.isInteger(a) && a >= 0 && a <= 3 ? a : 1.5;
    });
    const total = scores.reduce((s, a) => s + a, 0);
    const max = QUIZ.length * 3;
    return ORDER[Math.round((total / max) * (ORDER.length - 1))];
  }

  /** "C+ · Intermediate" */
  function describe(level) {
    const c = categoryOf(level);
    return c ? `${level} · ${c.label}` : String(level || '?');
  }

  return { ORDER, CATEGORIES, QUIZ, SOURCES, isLevel, rank, categoryOf, fromCategory, fromQuiz, describe };
})();
