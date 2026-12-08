export type GradableQuestion = {
  response_type?: string | null;
  expected_answer?: string | null;
  marks?: number | string | null;
};

export type GradableAnswer = {
  answer?: string;
  answers?: string[];
  working?: string;
  handwrittenPageAssigned?: boolean;
  handwrittenFileIndex?: number;
} | undefined;

const SUPERSCRIPTS: Record<string, string> = {
  "⁰": "0", "¹": "1", "²": "2", "³": "3", "⁴": "4",
  "⁵": "5", "⁶": "6", "⁷": "7", "⁸": "8", "⁹": "9",
  "⁺": "+", "⁻": "-",
};

function expandSuperscripts(value: string) {
  return value.replace(/[⁻⁺⁰¹²³⁴⁵⁶⁷⁸⁹]+/g, (run) => "^" + [...run].map((c) => SUPERSCRIPTS[c]).join(""));
}

function normalizeCommas(value: string) {
  // Strip thousands separators ("1,000" -> "1000"), keep coordinate/list commas
  // that have spaces after them ("3, 4"), and treat a single tight decimal
  // comma ("2,5") as a decimal point.
  const withoutThousands = value.replace(/(?<=\d),(?=\d{3}(?!\d))/g, "");
  if ((withoutThousands.match(/,/g) ?? []).length === 1) {
    return withoutThousands.replace(/(?<=\d),(?=\d)/, ".");
  }
  return withoutThousands;
}

export function normalizeAnswer(value: string) {
  return normalizeCommas(
    expandSuperscripts(value)
      .replace(/□/g, "×")
      .replace(/[−–—]/g, "-")
      .replace(/(\d)\s+(\d+\s*\/\s*\d+)/g, "$1+$2"),
  )
    .toLowerCase()
    .replace(/\s+/g, "");
}

// An accepted answer read from a mark-scheme PDF can lose its "×" and keep
// only the gap ("3  10^8", "3  4"), so there a run of two or more spaces next
// to a digit stands for ×. Words like "kinetic  energy" stay words, and a
// student who types two spaces never gets ×.
export function normalizeAcceptedAnswer(value: string) {
  return normalizeAnswer(value.replace(/(?<=\d)\s{2,}(?=\S)|(?<=\S)\s{2,}(?=\d)/g, "×"));
}

function normalizeUnitToken(raw: string) {
  return expandSuperscripts(raw)
    .replace(/[−–—]/g, "-")
    .replace(/[·⋅]/g, "")
    .replace(/\s+/g, "")
    .replace(/([a-zA-Z])(-?\d+)/g, "$1^$2");
}

type ParsedQuantity = { value: number; unit: string };

function parseQuantityAnswer(raw: string): ParsedQuantity | null {
  const cleaned = normalizeCommas(
    expandSuperscripts(raw)
      .replace(/□/g, "×")
      .replace(/[−–—]/g, "-"),
  ).trim();
  if (!cleaned) return null;

  let value = Number.NaN;
  let tail = "";

  // Mixed number: "2 1/3" or "-2 1/3" (checked before stripping whitespace).
  const mixed = /^([+-]?\d+)\s+(\d+)\s*\/\s*(\d+)(.*)$/.exec(cleaned);
  if (mixed) {
    const whole = Number(mixed[1]);
    const num = Number(mixed[2]);
    const den = Number(mixed[3]);
    if (den !== 0) {
      const sign = mixed[1].startsWith("-") ? -1 : 1;
      value = sign * (Math.abs(whole) + num / den);
      tail = mixed[4];
    }
  } else {
    // Simple fraction: "3/4" (must not be followed by algebraic operators).
    const frac = /^([+-]?\d+(?:\.\d+)?)\s*\/\s*([+-]?\d+(?:\.\d+)?)(.*)$/.exec(cleaned);
    if (frac && !/^\s*[=<>:+|,;()]/.test(frac[3])) {
      const den = Number(frac[2]);
      if (den !== 0) {
        value = Number(frac[1]) / den;
        tail = frac[3];
      }
    } else {
      // Decimal or scientific notation: "3 × 10^8 m/s", "6.0×10^-3m", "3e8".
      const num = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(?:(?:\s*[×x*]\s*10\s*\^?\s*|e)([+-]?\d+))?(.*)$/i.exec(cleaned);
      if (num) {
        const exp = num[2] ? `e${num[2]}` : "";
        value = Number(`${num[1]}${exp}`);
        tail = num[3];
      }
    }
  }

  if (!Number.isFinite(value)) return null;
  const trimmedTail = tail.trim();
  // Reject expressions, equations, inequalities, ratios, coordinates, and
  // bare algebraic variables ("3x + 2", "x < 5", "12:5", "3, 4", "3x").
  if (trimmedTail) {
    if (/[=<>:+|,;()[\]]/.test(trimmedTail)) return null;
    if (/^(?:[xyznab]\b|\d|[+\-*/])/i.test(trimmedTail)) return null;
  }
  return { value, unit: trimmedTail ? normalizeUnitToken(trimmedTail) : "" };
}

export function parseNumericAnswer(value: string): number {
  return parseQuantityAnswer(value)?.value ?? Number.NaN;
}

export function gradeQuestion(question: GradableQuestion, answer: GradableAnswer) {
  const filledBoxes = answer?.answers?.filter((value) => String(value).trim()) ?? [];
  const response = (
    filledBoxes.join(" | ") ||
    String(answer?.answer || "")
  ).trim();
  const expected = String(question.expected_answer || "").trim();
  const maximum = Number(question.marks || 0);

  if (answer?.handwrittenPageAssigned && !response) {
    return {
      proposed: null as number | null,
      confidence: "review",
      rationale: `Handwritten response assigned from submitted page ${Number(answer.handwrittenFileIndex || 0) + 1}; teacher marking is required.`,
      maximum,
    };
  }
  if (question.response_type === "drawing") {
    return { proposed: null as number | null, confidence: "review", rationale: "Drawing response: inspect the submitted annotation.", maximum };
  }
  // Each accepted variant is checked both as written, and as its final result
  // (the text after its last "="), so a mark scheme that shows full working
  // (e.g. "23 × 3.4 ... = (23+160)v ... v = 0.43 m s-1") still matches a
  // student who — correctly — just wrote the final answer.
  const rawVariants = expected.split("|").map((variant) => variant.trim());
  const rawOptions = [
    ...(filledBoxes.length > 1 ? [expected] : []),
    ...rawVariants.flatMap((variant) => {
      const options = [variant];
      const equalsParts = variant.split("=");
      if (equalsParts.length > 1) options.push(equalsParts[equalsParts.length - 1].trim());
      return options;
    }),
  ].filter(Boolean);
  const accepted = rawOptions
    .map((raw) => ({ raw, normalized: normalizeAcceptedAnswer(raw) }))
    // An empty variant ("5 |", or "v =" with nothing after it) would match a
    // blank answer and give it full marks.
    .filter((entry) => Boolean(entry.normalized));
  if (!accepted.length) {
    return { proposed: null as number | null, confidence: "review", rationale: "No accepted answer has been configured for this question.", maximum };
  }

  const normalizedResponse = normalizeAnswer(response);
  const submittedQty = parseQuantityAnswer(response);
  const matches = accepted.some((option) => {
    if (option.normalized === normalizedResponse) return true;
    const optionRaw = option.raw.replace(/(?<=\d)\s{2,}(?=\S)|(?<=\S)\s{2,}(?=\d)/g, "×");
    const optionQty = parseQuantityAnswer(optionRaw);
    if (!optionQty || !submittedQty) return false;
    // If both the accepted answer and student response specify units, require
    // the units to match so "5 cm" never scores full marks against "5 m".
    if (optionQty.unit && submittedQty.unit && optionQty.unit !== submittedQty.unit) return false;
    return Math.abs(submittedQty.value - optionQty.value) <= Math.max(1e-9, Math.abs(optionQty.value) * 1e-6);
  });

  const proposed = matches ? maximum : 0;
  const confidence = matches ? "high" : answer?.working?.trim() ? "review" : "medium";
  const rationale = matches
    ? "The final answer matches an accepted answer exactly or is numerically equivalent."
    : answer?.working?.trim()
      ? "The final answer does not match; inspect the working for method marks."
      : "The final answer does not match an accepted answer.";

  return { proposed, confidence, rationale, maximum };
}
