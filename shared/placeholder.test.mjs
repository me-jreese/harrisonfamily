// The unknown-parent placeholder rule (HFY-TSK-459). Synthetic objects only. Run with: node --test shared/placeholder.test.mjs
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isPlaceholderPerson, placeholderHandles, stripPlaceholders } from './placeholder.mjs';

const MARK = { _class: 'Attribute', type: { _class: 'AttributeType', value: 0, string: 'hfy-placeholder' }, value: 'unknown-parent' };
const person = (handle, first, last, extra = {}) => ({
  _class: 'Person', handle, gramps_id: handle.toUpperCase(), primary_name: { first_name: first, surname_list: [{ surname: last, primary: true }] },
  event_ref_list: [], family_list: [], parent_family_list: [], attribute_list: [], person_ref_list: [], ...extra,
});

describe('isPlaceholderPerson', () => {
  it('the attribute is the primary rule, whatever the name and links', () => {
    assert.equal(isPlaceholderPerson(person('a', 'Real', 'Name', { attribute_list: [MARK], family_list: ['x', 'y', 'z'] })), true);
    assert.equal(isPlaceholderPerson(person('a', 'Real', 'Name', { attribute_list: [{ ...MARK, value: 'other' }] })), false);
    assert.equal(isPlaceholderPerson(person('a', 'Real', 'Name', { attribute_list: [{ ...MARK, private: true }] })), true);
  });

  it('the fallback is exactly Unknown Unknown, no events, no parent family, at most one family', () => {
    assert.equal(isPlaceholderPerson(person('a', 'Unknown', 'Unknown', { family_list: ['f'] })), true);
    assert.equal(isPlaceholderPerson(person('a', 'Unknown', 'Unknowns')), false);
    assert.equal(isPlaceholderPerson(person('a', 'unknown', 'Unknown')), false);
    assert.equal(isPlaceholderPerson(person('a', 'Unknown', 'Unknown', { event_ref_list: [{ ref: 'e' }] })), false);
    assert.equal(isPlaceholderPerson(person('a', 'Unknown', 'Unknown', { parent_family_list: ['g'] })), false);
    assert.equal(isPlaceholderPerson(person('a', 'Unknown', 'Unknown', { family_list: ['f', 'g'] })), false);
  });
});

describe('stripPlaceholders', () => {
  const objects = () => [
    person('p', 'Pat', 'Aster', { person_ref_list: [{ ref: 'x' }, { ref: 'q' }] }),
    person('q', 'Quin', 'Birch'),
    person('x', 'Zed', 'Zed', { attribute_list: [MARK] }),
    { _class: 'Family', handle: 'f', father_handle: 'p', mother_handle: 'x', child_ref_list: [{ ref: 'x' }, { ref: 'q' }] },
  ];

  it('removes the person, empties the slot and the child reference, and counts', () => {
    const input = objects();
    const before = JSON.stringify(input);
    const r = stripPlaceholders(input);
    assert.equal(r.hidden, 1);
    assert.deepEqual(r.objects.filter((o) => o._class === 'Person').map((o) => o.handle), ['p', 'q']);
    const fam = r.objects.find((o) => o._class === 'Family');
    assert.equal(fam.father_handle, 'p');
    assert.equal(fam.mother_handle, null);
    assert.deepEqual(fam.child_ref_list, [{ ref: 'q' }]);
    assert.deepEqual(r.objects.find((o) => o.handle === 'p').person_ref_list, [{ ref: 'q' }]);
    assert.equal(JSON.stringify(input), before, 'the input is not mutated');
  });

  it('returns the same list when nothing is a placeholder', () => {
    const input = objects().filter((o) => o.handle !== 'x');
    const r = stripPlaceholders(input);
    assert.equal(r.hidden, 0);
    assert.equal(r.objects, input);
    assert.deepEqual([...placeholderHandles(objects())], ['x']);
  });
});
