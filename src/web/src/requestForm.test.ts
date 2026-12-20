import { describe, expect, it } from 'vitest';
import {
  formFromRequest,
  mergeFormFromRequest,
  patchFromForm,
  type RequestFormField,
  type RequestFormState,
} from './requestForm';
import { makeRequest } from './test/fixtures';

describe('request form mapping', () => {
  it('round-trips nullable fields through blank form values', () => {
    const form = formFromRequest(
      makeRequest({
        title: ' Build it ',
        targetRepo: '/repo',
        acceptanceCriteria: null,
        context: 'why',
        skills: ['tdd', 'release'],
        model: 'm1',
        effort: 'high',
        cellId: 'c1',
        harness: 'opencode',
      }),
    );

    expect(form).toMatchObject({
      targetRepo: '/repo',
      acceptanceCriteria: '',
      skillsText: 'tdd, release',
      effort: 'high',
      cellId: 'c1',
      harness: 'opencode',
    });

    expect(patchFromForm(form, '  ')).toEqual({
      title: 'Build it',
      body: '',
      targetRepo: '/repo',
      acceptanceCriteria: null,
      context: 'why',
      skills: ['tdd', 'release'],
      groomed: false,
      model: 'm1',
      effort: 'high',
      kbDigest: true,
      digest: null,
      cellId: 'c1',
      harness: 'opencode',
    });
  });

  it('clears blank nullable fields and normalizes skills', () => {
    const form = formFromRequest(makeRequest({ targetRepo: null, skills: [] }));
    form.targetRepo = '  ';
    form.skillsText = ' alpha, , beta ';

    const patch = patchFromForm(form, ' digest ');
    expect(patch).toMatchObject({
      targetRepo: null,
      acceptanceCriteria: null,
      context: null,
      skills: ['alpha', 'beta'],
      model: null,
      effort: null,
      cellId: null,
      digest: ' digest ',
    });
  });
});

describe('merging a server row into the request form', () => {
  const current: RequestFormState = {
    title: 'Unsaved title',
    body: 'Unsaved body',
    targetRepo: '/unsaved/repo',
    acceptanceCriteria: 'Unsaved criteria',
    context: 'Unsaved context',
    skillsText: 'unsaved, skills',
    groomed: true,
    model: 'unsaved-model',
    effort: 'high',
    kbDigest: false,
    cellId: 'unsaved-cell',
    harness: 'opencode',
  };
  const updated = makeRequest({
    title: 'Server title',
    body: 'Server body',
    targetRepo: '/server/repo',
    acceptanceCriteria: 'Server criteria',
    context: 'Server context',
    skills: ['server', 'skills'],
    groomed: false,
    model: 'server-model',
    effort: 'low',
    kbDigest: true,
    cellId: 'server-cell',
    harness: 'claude',
  });

  it('keeps dirty fields and adopts clean fields from the row', () => {
    const dirty = new Set<RequestFormField>(['title', 'skillsText', 'harness']);
    expect(mergeFormFromRequest(current, dirty, updated)).toEqual({
      ...formFromRequest(updated),
      title: current.title,
      skillsText: current.skillsText,
      harness: current.harness,
    });
  });

  it('adopts the whole row when clean and preserves the whole form when every field is dirty', () => {
    const fields = Object.keys(current) as RequestFormField[];
    expect(mergeFormFromRequest(current, new Set(), updated)).toEqual(formFromRequest(updated));
    expect(mergeFormFromRequest(current, new Set(fields), updated)).toEqual(current);
  });

  it('maps null server fields to blanks only for clean fields', () => {
    const blank = formFromRequest(makeRequest({ targetRepo: null, skills: [] }));
    const dirty = new Set<RequestFormField>(['targetRepo', 'skillsText']);
    const merged = mergeFormFromRequest(current, dirty, makeRequest({ targetRepo: null, skills: [] }));
    expect(merged).toMatchObject({
      targetRepo: current.targetRepo,
      skillsText: current.skillsText,
      acceptanceCriteria: blank.acceptanceCriteria,
      model: blank.model,
    });
  });
});
