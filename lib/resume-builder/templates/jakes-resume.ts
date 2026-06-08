import type {
  ApiDraftContent,
  ApiDraftEducation,
  ApiDraftExperience,
  ApiDraftPersonal,
  ApiDraftProject,
  ApiDraftSkillGroup
} from "@/lib/api-client";
import { registerTemplate } from "./registry";
import type { ParseResult, ResumeTemplate, SectionKey } from "./types";
import {
  extractBracedArg,
  extractDocumentBody,
  iterSections
} from "./helpers/latex-scan";
import { latexUnescape, trimUnescape } from "./helpers/latex-unescape";

// jakes-resume parser. Mirrors the macros emitted by
// sypher-api/internal/jobtracker/templates/resume_builder/jakes-resume.tex.tmpl.
//
// Anchors the parser relies on (any change to these requires a coordinated
// edit to the .tmpl):
//   - Header: `{\Huge\scshape <name>}` and optional `{\large <headline>}`,
//     contact line preceded by `\small ` and joined by ` $\cdot$ ` with
//     `\href{...}{...}` macros.
//   - Section headers: `\section*{<Label>}` with fixed labels.
//   - Experience / Education items: `\resumeSubheading{#1}{#2}{#3}{#4}`
//     where (#1=Company/School, #2=Dates, #3=Title/Degree, #4=Location/GPA).
//   - Project items: `\resumeProjectHeading{<heading>}{<link-or-empty>}`
//     where heading is `\textbf{Name} $|$ \emph{TechStack}` (TechStack
//     optional) and link is `\href{url}{url}`.
//   - Bullets: `\resumeItem{<text>}`.
//   - Skills: itemize block, each line `\textbf{Category}{: <items>} \\`.

const TEMPLATE_ID = "jakes-resume";

function parseTex(tex: string): ParseResult {
  const { body } = extractDocumentBody(tex);
  const { header, sections } = iterSections(body);

  const patch: Partial<ApiDraftContent> = {};
  const unresolvedSections: SectionKey[] = [];
  const scores: number[] = [];

  const personal = parseHeader(header);
  if (personal) {
    patch.personal = personal;
    scores.push(personal.name ? 1 : 0.5);
  } else {
    unresolvedSections.push("personal");
    scores.push(0);
  }

  for (const sec of sections) {
    const label = sec.label.trim().toLowerCase();
    switch (label) {
      case "summary": {
        const text = parseSummary(sec.body);
        if (text !== null) {
          patch.summary = text;
          scores.push(1);
        } else {
          unresolvedSections.push("summary");
          scores.push(0);
        }
        break;
      }
      case "experience":
      case "experiences": {
        const items = parseExperiences(sec.body);
        if (items.length > 0) {
          patch.experiences = items;
          scores.push(1);
        } else {
          unresolvedSections.push("experiences");
          scores.push(0);
        }
        break;
      }
      case "education":
      case "educations": {
        const items = parseEducations(sec.body);
        if (items.length > 0) {
          patch.educations = items;
          scores.push(1);
        } else {
          unresolvedSections.push("educations");
          scores.push(0);
        }
        break;
      }
      case "skills": {
        const items = parseSkills(sec.body);
        if (items.length > 0) {
          patch.skills = items;
          scores.push(1);
        } else {
          unresolvedSections.push("skills");
          scores.push(0);
        }
        break;
      }
      case "projects": {
        const items = parseProjects(sec.body);
        if (items.length > 0) {
          patch.projects = items;
          scores.push(1);
        } else {
          unresolvedSections.push("projects");
          scores.push(0);
        }
        break;
      }
      default:
        break;
    }
  }

  const confidence =
    scores.length === 0 ? 0 : scores.reduce((a, b) => a + b, 0) / scores.length;

  return { patch, unresolvedSections, confidence };
}

// ----------------------------------------------------------------------------
// Header → DraftPersonal
// ----------------------------------------------------------------------------

function parseHeader(header: string): ApiDraftPersonal | null {
  // Header anchor is `{\Huge\scshape <name>}` or `{\Huge \scshape <name>}`
  // depending on the alignment branch (center wraps the macros with a
  // space, left/noindent doesn't). Tolerate both.
  const nameMatch = /\{\\Huge\s*\\scshape\b/.exec(header);
  if (!nameMatch) return null;
  const nameArg = extractBracedArg(header, nameMatch.index);
  if (!nameArg) return null;

  const nameRaw = nameArg.content.replace(/^\s*\\Huge\s*\\scshape\s*/, "");
  const name = trimUnescape(nameRaw);

  let headline = "";
  let cursorEnd = nameArg.endIndex;
  const afterName = header.slice(nameArg.endIndex);
  const headlineMatch = /\{\\large\b/.exec(afterName);
  if (headlineMatch) {
    const headlineArg = extractBracedArg(afterName, headlineMatch.index);
    if (headlineArg) {
      headline = trimUnescape(
        headlineArg.content.replace(/^\s*\\large\s*/, "")
      );
      cursorEnd = nameArg.endIndex + headlineArg.endIndex;
    }
  }

  const personal: ApiDraftPersonal = { name };
  if (headline) personal.headline = headline;

  // Contact line lives after `\small ` in this template — one line, joined
  // by `$\cdot$`. The contactLine() helper on the backend emits the same
  // separator classic-v2 uses, so detection is identical.
  const contactRegion = header.slice(cursorEnd);
  const smallMatch = /\\small\b/.exec(contactRegion);
  if (smallMatch) {
    const after = contactRegion.slice(smallMatch.index + smallMatch[0].length);
    // Stop at `\end{center}` (centered branch) or the first blank line
    // (left branch), whichever comes first.
    const stop = after.search(/\\end\{center\}|\n\s*\n/);
    const slice = stop === -1 ? after : after.slice(0, stop);
    const contactLine = slice
      .split("\n")
      .map((l) => l.trim().replace(/\\\\\s*$/, "").trim())
      .find((l) => l.length > 0) ?? "";
    if (contactLine) {
      const parts = contactLine
        .split(/\s*\$\\cdot\$\s*/)
        .map((p) => p.trim())
        .filter((p) => p.length > 0);
      for (const part of parts) {
        assignContactPart(personal, part);
      }
    }
  }

  return personal;
}

function assignContactPart(personal: ApiDraftPersonal, raw: string): void {
  const mailto = /\\href\{mailto:([^}]+)\}\{[^}]*\}/.exec(raw);
  if (mailto) {
    personal.email = latexUnescape(mailto[1]);
    return;
  }
  const labelled = /\\href\{([^}]+)\}\{([^}]+)\}/.exec(raw);
  if (labelled) {
    const url = latexUnescape(labelled[1]);
    const label = labelled[2].trim().toLowerCase();
    if (label === "linkedin") personal.linkedinUrl = url;
    else if (label === "github") personal.githubUrl = url;
    else if (label === "website") personal.websiteUrl = url;
    else personal.websiteUrl = url;
    return;
  }
  const unescaped = latexUnescape(raw).trim();
  if (unescaped.includes("\\")) return;
  if (/^[+\d][\d\s\-()]{4,}$/.test(unescaped)) {
    personal.phone = unescaped;
    return;
  }
  if (unescaped) personal.location = unescaped;
}

// ----------------------------------------------------------------------------
// Section parsers
// ----------------------------------------------------------------------------

function parseSummary(body: string): string | null {
  const text = trimUnescape(body);
  return text.replace(/\\\\\s*$/, "").trim();
}

// splitSubheadings yields one chunk per `\resumeSubheading` call. Each
// chunk starts at the macro and runs up to the next subheading or to the
// `\resumeSubHeadingListEnd` close.
function splitSubheadings(body: string): string[] {
  const re = /\\resumeSubheading\b/g;
  const indices: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) indices.push(m.index);
  if (indices.length === 0) return [];
  const endIdx = body.indexOf("\\resumeSubHeadingListEnd");
  const stops = [...indices.slice(1), endIdx === -1 ? body.length : endIdx];
  return indices.map((start, i) => body.slice(start, stops[i]).trim());
}

// readFourArgs pulls the four brace groups after `\resumeSubheading`,
// tolerating whitespace and newlines between them.
function readFourArgs(chunk: string): [string, string, string, string] | null {
  const head = chunk.match(/^\\resumeSubheading\b/);
  if (!head) return null;
  let cursor = head[0].length;
  const args: string[] = [];
  for (let i = 0; i < 4; i++) {
    const a = extractBracedArgAcrossLines(chunk, cursor);
    if (!a) return null;
    args.push(a.content);
    cursor = a.endIndex;
  }
  return args as [string, string, string, string];
}

// extractBracedArgAcrossLines is extractBracedArg without the newline-bail
// in the seek. \resumeSubheading's args are formatted across multiple
// lines in the .tmpl, so the default helper would refuse to find the
// opening brace.
function extractBracedArgAcrossLines(
  src: string,
  startIndex: number
): { content: string; endIndex: number } | null {
  let i = startIndex;
  while (i < src.length && src[i] !== "{") i++;
  if (i >= src.length) return null;
  let depth = 0;
  const startContent = i + 1;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return { content: src.slice(startContent, i), endIndex: i + 1 };
      }
    }
  }
  return null;
}

function parseDateRange(range: string): {
  startDate: string;
  endDate: string;
  current: boolean;
} {
  const trimmed = range.trim();
  if (/\bPresent\b\s*$/.test(trimmed)) {
    return {
      startDate: trimmed.replace(/\s*--\s*Present\s*$/, "").trim(),
      endDate: "",
      current: true
    };
  }
  if (trimmed.includes(" -- ")) {
    const [s, e] = trimmed.split(" -- ");
    return { startDate: s.trim(), endDate: e.trim(), current: false };
  }
  return { startDate: trimmed, endDate: "", current: false };
}

function parseResumeItems(chunk: string): string[] {
  // \resumeItem{text} blocks — extract each braced arg.
  const out: string[] = [];
  const re = /\\resumeItem\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(chunk)) !== null) {
    const arg = extractBracedArgAcrossLines(chunk, m.index + m[0].length);
    if (arg) out.push(trimUnescape(arg.content));
  }
  return out;
}

function parseExperiences(body: string): ApiDraftExperience[] {
  return splitSubheadings(body)
    .map(parseExperienceItem)
    .filter((x): x is ApiDraftExperience => x !== null);
}

function parseExperienceItem(chunk: string): ApiDraftExperience | null {
  const args = readFourArgs(chunk);
  if (!args) return null;
  const [company, dateRange, title, location] = args;
  const { startDate, endDate, current } = parseDateRange(dateRange);

  const description = parseResumeItems(chunk);

  const out: ApiDraftExperience = {
    company: trimUnescape(company),
    title: trimUnescape(title),
    current
  };
  const loc = trimUnescape(location);
  if (loc) out.location = loc;
  if (startDate) out.startDate = startDate;
  if (endDate) out.endDate = endDate;
  if (description.length > 0) out.description = description;
  return out;
}

function parseEducations(body: string): ApiDraftEducation[] {
  return splitSubheadings(body)
    .map(parseEducationItem)
    .filter((x): x is ApiDraftEducation => x !== null);
}

function parseEducationItem(chunk: string): ApiDraftEducation | null {
  const args = readFourArgs(chunk);
  if (!args) return null;
  const [school, dateRange, degreeField, gpaRaw] = args;
  const { startDate, endDate } = parseDateRange(dateRange);

  // Degree + Field: "Degree, Field" (comma-space separated by the .tmpl).
  let degree = "";
  let field = "";
  const df = trimUnescape(degreeField);
  const ix = df.indexOf(", ");
  if (ix >= 0) {
    degree = df.slice(0, ix).trim();
    field = df.slice(ix + 2).trim();
  } else {
    degree = df;
  }

  // GPA arg is wrapped in `GPA: <value>` when set; empty when absent.
  let gpa = "";
  const gpaText = trimUnescape(gpaRaw);
  const gpaMatch = /^GPA:\s*(.+)$/.exec(gpaText);
  if (gpaMatch) gpa = gpaMatch[1].trim();
  else if (gpaText) gpa = gpaText;

  const description = parseResumeItems(chunk).join(" ").trim();

  const out: ApiDraftEducation = { school: trimUnescape(school) };
  if (degree) out.degree = degree;
  if (field) out.field = field;
  if (startDate) out.startDate = startDate;
  if (endDate) out.endDate = endDate;
  if (gpa) out.gpa = gpa;
  if (description) out.description = description;
  return out;
}

function parseProjects(body: string): ApiDraftProject[] {
  const re = /\\resumeProjectHeading\b/g;
  const indices: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) indices.push(m.index);
  if (indices.length === 0) return [];
  const endIdx = body.indexOf("\\resumeSubHeadingListEnd");
  const stops = [
    ...indices.slice(1),
    endIdx === -1 ? body.length : endIdx
  ];
  const out: ApiDraftProject[] = [];
  for (let i = 0; i < indices.length; i++) {
    const chunk = body.slice(indices[i], stops[i]);
    const parsed = parseProjectItem(chunk);
    if (parsed) out.push(parsed);
  }
  return out;
}

function parseProjectItem(chunk: string): ApiDraftProject | null {
  // \resumeProjectHeading takes 2 args: heading and link-or-empty.
  let cursor = "\\resumeProjectHeading".length;
  const headArg = extractBracedArgAcrossLines(chunk, cursor);
  if (!headArg) return null;
  const linkArg = extractBracedArgAcrossLines(chunk, headArg.endIndex);

  // Heading shape: `\textbf{Name} $|$ \emph{TechStack}` OR `\textbf{Name}`.
  const nameMatch = /\\textbf\{([^}]*)\}/.exec(headArg.content);
  if (!nameMatch) return null;
  const name = trimUnescape(nameMatch[1]);

  let techStack = "";
  const emphMatch = /\\emph\{([^}]*)\}/.exec(headArg.content);
  if (emphMatch) techStack = trimUnescape(emphMatch[1]);

  // Link arg shape: `\href{url}{label}` OR empty.
  let link = "";
  if (linkArg) {
    const href = /\\href\{([^}]+)\}\{[^}]*\}/.exec(linkArg.content);
    if (href) link = latexUnescape(href[1]);
  }

  const description = parseResumeItems(chunk).join(" ").trim();

  const out: ApiDraftProject = { name };
  if (description) out.description = description;
  if (techStack) out.techStack = techStack;
  if (link) out.link = link;
  return out;
}

function parseSkills(body: string): ApiDraftSkillGroup[] {
  // Skills are flat lines inside one itemize: `\textbf{Cat}{: items} \\`.
  // We don't bother with the env wrapper — anchor on `\textbf{...}{:` and
  // capture the items up to the line-end `\\`.
  const out: ApiDraftSkillGroup[] = [];
  const re = /\\textbf\{([^}]*)\}\{:\s*([^}]*?)\}\s*\\\\/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const category = trimUnescape(m[1]);
    const items = m[2]
      .split(/,\s*/)
      .map(trimUnescape)
      .filter((s) => s.length > 0);
    if (category || items.length > 0) {
      out.push({ category, items });
    }
  }
  return out;
}

// ----------------------------------------------------------------------------
// Registration
// ----------------------------------------------------------------------------

const jakesResume: ResumeTemplate = {
  id: TEMPLATE_ID,
  label: "Jake's Resume",
  description:
    "The classic Overleaf CV — small-caps section headers with rule, custom \\resumeSubheading macros, tight margins. Single-column, ATS-friendly, the format hiring managers see most often.",
  tags: ["ATS-friendly", "Single-column", "Compact"],
  parseTex
};

registerTemplate(jakesResume);

export { jakesResume, parseTex };
