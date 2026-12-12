// Tiny builders for test workflows.
let n = 0;
export const node = (name, type, parameters = {}, extra = {}) => ({
  id: String(++n), name, type: type.includes('.') ? type : `n8n-nodes-base.${type}`, typeVersion: 1, position: [n * 200, 0], parameters, ...extra,
});
export const chain = (...names) => {
  const c = {};
  for (let i = 0; i < names.length - 1; i++) {
    c[names[i]] = c[names[i]] || { main: [[]] };
    c[names[i]].main[0].push({ node: names[i + 1], type: 'main', index: 0 });
  }
  return c;
};
export const wf = (nodes, connections = {}, extra = {}) => ({ name: 'test', nodes, connections, settings: { executionOrder: 'v1' }, ...extra });
export const rulesOf = (result) => result.findings.map((f) => `${f.rule}${f.node ? `@${f.node}` : ''}`);
