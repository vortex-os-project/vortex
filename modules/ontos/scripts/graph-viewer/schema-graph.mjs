// 온톨로지 스키마를 그래프로 합성한다 — 노드 = 대상 유형, 간선 = (출발 유형 → 도착 유형) 쌍.
//
// 왜 "관측된 쌍"인가. 규칙표를 그대로 펼치면 두 방향으로 그림이 무너진다. 정의역이 열린 관계
// (relates-to: 모두 → 모두)를 펼치면 모든 유형이 서로 연결되어 읽을 수 없고, 반대로 그 관계를
// 빼 버리면 documented-in 밖에 없는 doc 유형이 연결선 0개가 되어 "외딴 노드" 서랍으로
// 사라진다(2026-08-23 관측: 화면에 5개만 남았다). 그래서 간선은 실제 데이터에서 관측된
// (관계, 출발유형, 도착유형) 쌍으로 만든다 — 허용 규칙 전체는 오른쪽 규칙표가 따로 보여준다.
//
// 자기관계는 따로 돌려준다. 같은 유형끼리의 관계(문제 --recurs-as--> 문제 = 228건)가 이 그래프에서
// 가장 큰 사실인데 선으로는 길이 0이라 그릴 수 없다. 그리는 쪽에서 고리로 표현하도록 분리한다.
export function synthesizeSchema({ objects, relations, domainRange, typeKo, typeOrder }) {
  const typeOf = new Map();
  for (const o of objects) typeOf.set(o.id, o.type);

  const objCount = {};
  for (const o of objects) objCount[o.type] = (objCount[o.type] || 0) + 1;

  const pairCount = new Map(); // "rel\u0000src\u0000tgt" → 건수
  const relTotal = {};
  for (const r of relations) {
    relTotal[r.rel] = (relTotal[r.rel] || 0) + 1;
    const s = typeOf.get(r.source);
    const t = typeOf.get(r.target);
    if (!s || !t) continue;
    pairCount.set(r.rel + "\u0000" + s + "\u0000" + t, (pairCount.get(r.rel + "\u0000" + s + "\u0000" + t) || 0) + 1);
  }

  // 유형 목록: 어휘에 정의된 순서를 유지하고, 데이터에만 있는 유형도 빠뜨리지 않는다.
  const types = [];
  for (const t of typeOrder || []) if (!types.includes(t)) types.push(t);
  for (const t of Object.keys(objCount)) if (!types.includes(t)) types.push(t);

  const selfRels = {}; // "type:<t>" → [{rel, n}]
  const edges = [];
  for (const [key, n] of pairCount) {
    const [rel, s, t] = key.split("\u0000");
    if (!types.includes(s) || !types.includes(t)) continue;
    if (s === t) {
      (selfRels["type:" + s] = selfRels["type:" + s] || []).push({ rel, n });
      continue;
    }
    edges.push({ rel, source: "type:" + s, target: "type:" + t, confidence: n });
  }
  for (const k of Object.keys(selfRels)) selfRels[k].sort((a, b) => b.n - a.n);
  edges.sort((a, b) => b.confidence - a.confidence);

  const nodes = types.map((t) => ({
    id: "type:" + t,
    type: t,
    subtype: "",
    label: (typeKo[t] || t) + " " + (objCount[t] || 0) + "개" + (selfRels["type:" + t] ? " \u21bb" : ""),
  }));

  // 규칙표: 허용된 관계 전체 + 실제 건수. 건수 0 은 "허용되지만 아직 쓰이지 않은 관계"다.
  const ruleRows = Object.keys(domainRange || {}).map((rel) => {
    const v = domainRange[rel] || {};
    return {
      rel,
      domain: v.domain || [],
      range: v.range || [],
      symmetric: !!v.symmetric,
      n: relTotal[rel] || 0,
    };
  });

  return { nodes, edges, selfRels, ruleRows, objCount, relTotal };
}

// 관계를 노드로 그리는 스키마 (이분 그래프).
//
// 왜 이렇게 바꾸나 — 유형만 노드로 두면 두 문제가 동시에 생긴다(운영자 관측 2026-08-24).
//  (1) 같은 유형끼리의 관계를 선으로 그릴 수 없어 고리로 표현해야 하는데, 접한 동심원은
//      직관적이지 않다("저 원들은 뭔지 모르겠다", "노드 한 변에 붙어 있는게 직관적인가").
//  (2) 그림이 실제보다 빈약해 보인다. 관측된 유형쌍 12종 중 4종이 자기쌍이라 선으로는
//      8개만 남는다. 허용되지만 안 쓰인 관계 4종은 아예 보이지 않는다.
//
// 관계 자체를 노드로 두면 둘 다 사라진다. `문제 → 재발 → 문제` 처럼 자기관계도 보통 경로가
// 되므로 특수 도형이 필요 없고, 안 쓰인 관계도 연결선 없는 노드로 존재를 드러낸다.
// RDF/OWL 도구가 온톨로지를 그리는 방식과 같다.
export function synthesizeSchemaBipartite(input) {
  const base = synthesizeSchema(input);
  const { typeKo, domainRange } = input;

  // 유형 노드는 그대로 쓰되, 자기관계 표시(↻)는 이제 불필요하므로 라벨에서 뺀다.
  const nodes = base.nodes.map((n) => ({ ...n, label: n.label.replace(" \u21bb", "") }));

  // 관측된 (관계, 출발유형, 도착유형) 쌍을 되살린다 — 선으로 그린 것 + 자기쌍 모두.
  const pairs = [];
  for (const e of base.edges) {
    pairs.push({ rel: e.rel, s: e.source, t: e.target, n: e.confidence });
  }
  for (const key of Object.keys(base.selfRels)) {
    for (const sr of base.selfRels[key]) pairs.push({ rel: sr.rel, s: key, t: key, n: sr.n });
  }

  const REL_KO = {
    "recurs-as": "재발", "covered-by": "방어", causes: "유발", supersedes: "대체",
    affects: "영향", "depends-on": "의존", "resolved-by": "해결", contradicts: "상충",
    applies: "적용", "builds-on": "기반", "relates-to": "관련", "sibling-of": "형제",
    "enforced-by": "집행", "documented-in": "문서화",
  };

  // 관계 노드: 규칙표에 있는 전부. 건수 0 이면 "허용되지만 아직 안 쓰임"이 되어 그 자체로 정보다.
  const edges = [];
  const used = new Set(pairs.map((p) => p.rel));
  for (const row of base.ruleRows) {
    const id = "rel:" + row.rel;
    nodes.push({
      id, type: "relation", subtype: "",
      label: (REL_KO[row.rel] || row.rel) + " " + row.n + (used.has(row.rel) ? "" : " (미사용)"),
    });
  }
  for (const p of pairs) {
    edges.push({ rel: p.rel, source: p.s, target: "rel:" + p.rel, confidence: p.n });
    edges.push({ rel: p.rel, source: "rel:" + p.rel, target: p.t, confidence: p.n });
  }

  void typeKo; void domainRange;
  return { nodes, edges, ruleRows: base.ruleRows, selfRels: base.selfRels };
}
