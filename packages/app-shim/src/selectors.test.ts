import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { UiNode } from '@muse-hands/shared';
import {
  compileSelectorRegex,
  findAllNodesByChain,
  findNodeByChain,
  findNodesByChain,
  getSelectorChain,
  loadSelectorRegistry,
  parseSelectorRegistryYaml,
  selectProfile,
} from './selectors.js';

function makeTree(): UiNode {
  return {
    id: 'root',
    className: 'android.widget.FrameLayout',
    clickable: false,
    editable: false,
    scrollable: false,
    bounds: { left: 0, top: 0, right: 1080, bottom: 2400 },
    children: [
      {
        id: 'top_menu',
        className: 'android.widget.ImageButton',
        contentDesc: 'Open navigation menu',
        clickable: true,
        editable: false,
        scrollable: false,
        bounds: { left: 20, top: 80, right: 140, bottom: 200 },
        children: [],
      },
      {
        id: 'search_top',
        className: 'android.widget.EditText',
        clickable: true,
        editable: true,
        scrollable: false,
        bounds: { left: 160, top: 90, right: 900, bottom: 190 },
        children: [],
      },
      {
        id: 'copy_1',
        className: 'android.widget.ImageButton',
        contentDesc: 'Copy message',
        clickable: true,
        editable: false,
        scrollable: false,
        bounds: { left: 800, top: 800, right: 920, bottom: 900 },
        children: [],
      },
      {
        id: 'copy_2',
        className: 'android.widget.ImageButton',
        contentDesc: 'COPY RESPONSE',
        clickable: true,
        editable: false,
        scrollable: false,
        bounds: { left: 800, top: 1500, right: 920, bottom: 1600 },
        children: [],
      },
      {
        id: 'composer',
        className: 'android.widget.EditText',
        contentDesc: 'Ask Muse',
        clickable: true,
        editable: true,
        scrollable: false,
        bounds: { left: 40, top: 2100, right: 900, bottom: 2260 },
        children: [],
      },
      {
        id: 'send',
        className: 'android.widget.ImageButton',
        contentDesc: 'Send Message',
        clickable: true,
        editable: false,
        scrollable: false,
        bounds: { left: 920, top: 2100, right: 1040, bottom: 2260 },
        children: [],
      },
    ],
  };
}

describe('selector registry & matcher', () => {
  it('loads selectors/com.facebook.aura.yaml cleanly', () => {
    const registry = loadSelectorRegistry();
    assert.equal(registry.package, 'com.facebook.aura');
    assert.ok(registry.profiles.length >= 1);

    const profile = selectProfile(registry, 999999);
    const tree = makeTree();

    const composer = findNodeByChain(
      tree,
      getSelectorChain(profile, 'composer_input'),
    );
    assert.equal(composer?.id, 'composer');

    const send = findNodeByChain(tree, getSelectorChain(profile, 'send_button'));
    assert.equal(send?.id, 'send');

    const copyLast = findNodeByChain(
      tree,
      getSelectorChain(profile, 'copy_button_last'),
    );
    assert.equal(copyLast?.id, 'copy_2');
  });

  it('compiles Java-style (?i) regex flags safely in JS', () => {
    const re = compileSelectorRegex('(?i)^(send|send message)$');
    assert.ok(re.flags.includes('i'));
    assert.equal(re.test('SEND MESSAGE'), true);
    assert.equal(re.test('cancel'), false);
  });

  it('selects highest matching profile for versionCode', () => {
    const reg = parseSelectorRegistryYaml(`
package: com.facebook.aura
profiles:
  - id: base
    minVersionCode: 0
    selectors:
      send_button: [{ textRegex: "(?i)^send$" }]
  - id: v200
    minVersionCode: 200
    selectors:
      send_button: [{ resourceId: "com.facebook.aura:id/send_v2" }]
  - id: v500
    minVersionCode: 500
    selectors:
      send_button: [{ resourceId: "com.facebook.aura:id/send_v5" }]
`);
    assert.equal(selectProfile(reg, null).id, 'base');
    assert.equal(selectProfile(reg, 150).id, 'base');
    assert.equal(selectProfile(reg, 200).id, 'v200');
    assert.equal(selectProfile(reg, 499).id, 'v200');
    assert.equal(selectProfile(reg, 900).id, 'v500');
  });

  it('matches region top_20, bottom_25, and fallback chains', () => {
    const tree = makeTree();
    assert.equal(
      findNodeByChain(tree, [
        { className: 'android.widget.EditText', region: 'top_20' },
      ])?.id,
      'search_top',
    );
    assert.equal(
      findNodeByChain(tree, [
        { resourceId: 'missing:id/nope' },
        { className: 'android.widget.EditText', region: 'bottom_25' },
      ])?.id,
      'composer',
    );
    assert.equal(
      findNodeByChain(tree, [
        { contentDescRegex: '(?i)^copy', pick: 'first' },
      ])?.id,
      'copy_1',
    );
    assert.equal(
      findNodeByChain(tree, [
        { contentDescRegex: '(?i)^copy', pick: 'last' },
      ])?.id,
      'copy_2',
    );
    assert.deepEqual(
      findNodesByChain(tree, [
        { contentDescRegex: '(?i)^copy', pick: 'last' },
      ]).map((n) => n.id),
      ['copy_1', 'copy_2'],
    );
  });

  it('findAllNodesByChain combines resourceId predicates in tree order for hatch-message-assistant and hatch-message-assistant-latest', () => {
    const registry = loadSelectorRegistry();
    const profile = selectProfile(registry, 1062601612);
    const fallbackProfile = selectProfile(registry, 0);

    const hatchTree: UiNode = {
      id: 'root',
      className: 'android.widget.FrameLayout',
      clickable: false,
      editable: false,
      scrollable: false,
      bounds: { left: 0, top: 0, right: 1080, bottom: 2400 },
      children: [
        {
          id: 'bubble_old',
          className: 'android.view.View',
          resourceId: 'hatch-message-assistant',
          clickable: false,
          editable: false,
          scrollable: false,
          bounds: { left: 40, top: 200, right: 1000, bottom: 320 },
          children: [
            {
              id: 'bubble_old_txt',
              className: 'android.widget.TextView',
              text: 'ALPHA_1',
              clickable: false,
              editable: false,
              scrollable: false,
              bounds: { left: 40, top: 200, right: 1000, bottom: 320 },
              children: [],
            },
          ],
        },
        {
          id: 'user_msg',
          className: 'android.view.View',
          resourceId: 'hatch-message-user',
          clickable: false,
          editable: false,
          scrollable: false,
          bounds: { left: 40, top: 340, right: 1000, bottom: 440 },
          children: [
            {
              id: 'user_txt',
              className: 'android.widget.TextView',
              text: 'Next prompt',
              clickable: false,
              editable: false,
              scrollable: false,
              bounds: { left: 40, top: 340, right: 1000, bottom: 440 },
              children: [],
            },
          ],
        },
        {
          id: 'bubble_latest',
          className: 'android.view.View',
          resourceId: 'hatch-message-assistant-latest',
          clickable: false,
          editable: false,
          scrollable: false,
          bounds: { left: 40, top: 460, right: 1000, bottom: 580 },
          children: [
            {
              id: 'bubble_latest_txt',
              className: 'android.widget.TextView',
              text: 'BETA_2',
              clickable: false,
              editable: false,
              scrollable: false,
              bounds: { left: 40, top: 460, right: 1000, bottom: 580 },
              children: [],
            },
          ],
        },
      ],
    };

    const chain = getSelectorChain(profile, 'assistant_bubble_last');
    assert.deepEqual(
      findAllNodesByChain(hatchTree, chain).map((n) => n.id),
      ['bubble_old', 'bubble_latest'],
    );
    assert.equal(findNodeByChain(hatchTree, chain)?.id, 'bubble_latest');

    const fallbackChain = getSelectorChain(fallbackProfile, 'assistant_bubble_last');
    assert.deepEqual(
      findAllNodesByChain(hatchTree, fallbackChain).map((n) => n.id),
      ['bubble_old', 'bubble_latest'],
    );
  });
});
