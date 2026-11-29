// The unknown-parent placeholder never reaches the graph (HFY-TSK-459). Synthetic ids and names only.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildFamilyGraph } from '../src/build.mjs';
import { Tree } from './fixtures/gramps.mjs';
import { GENERATED_AT, NOW } from './helpers.mjs';

const MARK = { _class: 'Attribute', type: { _class: 'AttributeType', value: 0, string: 'hfy-placeholder' }, value: 'unknown-parent' };
const build = (objects) => buildFamilyGraph(objects, { generatedAt: GENERATED_AT, now: NOW });

function tree({ placeholder = true, marked = true } = {}) {
  const t = new Tree();
  t.person('I1', { given: 'Pat', surname: 'Aster', gender: 1, birth: { when: { year: 1950 } } });
  t.person('I2', { given: 'Quin', surname: 'Birch', gender: 0, birth: { when: { year: 1952 } } });
  t.person('I3', { given: 'Kai', surname: 'Aster', gender: 1, birth: { when: { year: 1975 } } });
  t.person('I4', { given: 'Lee', surname: 'Aster', gender: 0, birth: { when: { year: 1980 } } });
  if (placeholder) t.person('I9', { given: 'Unknown', surname: 'Unknown', gender: 2 });
  t.family('F1', { father: 'I1', mother: 'I2', children: [{ id: 'I3' }] });
  t.family('F2', { father: 'I1', mother: placeholder ? 'I9' : null, children: [{ id: 'I4' }] });
  const objects = t.list().map((o) => {
    if (o._class !== 'Person') return o;
    if (o.gramps_id === 'I9' && marked) return { ...o, attribute_list: [MARK] };
    return o;
  });
  return objects;
}

describe('the unknown-parent placeholder in the graph', () => {
  it('is not a person, a partner, an edge or a count; the union keeps the known parent and the child', () => {
    const r = build(tree());
    const { graph } = r;
    assert.deepEqual(graph.people.map((p) => p.id), ['I1', 'I2', 'I3', 'I4']);
    const f2 = graph.unions.find((u) => u.id === 'F2');
    assert.deepEqual(f2.partners, ['I1']);
    assert.deepEqual(f2.children.map((c) => c.id), ['I4']);
    assert.deepEqual(Object.keys(f2.children[0].rel), ['I1']);
    assert.ok(!JSON.stringify(graph).includes('I9'));
    assert.ok(!JSON.stringify(graph).includes('Unknown'));
    assert.equal(r.report.placeholdersHidden, 1);
    assert.deepEqual(r.report.warnings, build(tree({ placeholder: false })).report.warnings, 'no warning of its own');
  });

  it('gives the same graph, byte for byte, as a tree that never had the placeholder', () => {
    const withIt = build(tree());
    const without = build(tree({ placeholder: false }));
    assert.equal(without.report.placeholdersHidden, 0);
    assert.equal(JSON.stringify(withIt.graph), JSON.stringify(without.graph));
  });

  it('the Unknown Unknown fallback hides an unmarked placeholder, and a person with events stays', () => {
    assert.deepEqual(build(tree({ marked: false })).graph.people.map((p) => p.id), ['I1', 'I2', 'I3', 'I4']);
    const t = new Tree();
    t.person('I1', { given: 'Unknown', surname: 'Unknown', birth: { when: { year: 1900 } } });
    assert.deepEqual(build(t.list()).graph.people.map((p) => p.id), ['I1']);
  });

  it('does not change the objects it was given', () => {
    const objects = tree();
    const before = JSON.stringify(objects);
    build(objects);
    assert.equal(JSON.stringify(objects), before);
  });
});
