import type { DecisionTemplateInput } from "./types.js";

/**
 * Render a new Decision-Log entry body from the convention used in the
 * obsidian-vault `_TEMPLATE.md`. Caller is responsible for writing the
 * result to disk via {@link DecisionStore.pathFor}.
 *
 * The output deliberately mirrors the human-authored template so the
 * shape stays consistent whether the entry was created by hand or by
 * this helper.
 */
export function renderTemplate(input: DecisionTemplateInput): string {
  const tags = ["decision-log", ...(input.tags ?? [])];
  const tagsLine = tags.map((t) => `"${t}"`).join(", ");
  const area = input.area ?? "홈랩 / 회사 / 개인";

  return [
    "---",
    "type: decision-log",
    "status: active",
    "privacy: personal",
    `created: ${input.date}`,
    `updated: ${input.date}`,
    `tags: [${tagsLine}]`,
    "---",
    "",
    `# ${input.title}`,
    "",
    `- **날짜**: ${input.date}`,
    `- **영역**: ${area}`,
    "- **태그**: #decision-log",
    "",
    "## 상황",
    "",
    "{무슨 문제가 있었는지, 왜 판단이 필요했는지. 2~3문장이면 충분}",
    "",
    "## 선택지",
    "",
    "| 안 | 내용 | 장점 | 단점 |",
    "|----|------|------|------|",
    "| A | | | |",
    "| B | | | |",
    "| C | | | |",
    "",
    "## 내 선택: {A/B/C}",
    "",
    "## 왜 이걸 골랐나",
    "",
    "{여기가 핵심. 판단의 진짜 근거를 솔직하게.}",
    "",
    "## 원칙 (반복되면 패턴이 보인다)",
    "",
    "> {이 결정에서 드러난 판단 기준을 한 문장으로.}",
    "",
    "## 결과 (선택사항)",
    "",
    "{검증 가능한 결정에 한해 작성. 성격·취향 기록은 이 섹션을 삭제해도 된다.}",
    "",
  ].join("\n");
}
