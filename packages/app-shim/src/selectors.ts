import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import type {
  SelectorChain,
  SelectorPredicate,
  UiNode,
} from '@muse-hands/shared';

export interface SelectorProfile {
  id: string;
  minVersionCode: number;
  selectors: Record<string, SelectorChain>;
}

export interface SelectorRegistry {
  package: string;
  profiles: SelectorProfile[];
}

export function getDefaultSelectorsPath(): string {
  const candidates = [
    path.resolve(process.cwd(), 'selectors', 'com.facebook.aura.yaml'),
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      '..',
      'selectors',
      'com.facebook.aura.yaml',
    ),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[0]!;
}

export function loadSelectorRegistry(yamlPath?: string): SelectorRegistry {
  const targetPath = yamlPath ?? getDefaultSelectorsPath();
  const raw = readFileSync(targetPath, 'utf8');
  return parseSelectorRegistryYaml(raw);
}

export function parseSelectorRegistryYaml(yamlText: string): SelectorRegistry {
  const parsed = yaml.load(yamlText) as Record<string, unknown> | null;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Selector registry YAML must be an object');
  }
  const pkg = typeof parsed.package === 'string' ? parsed.package : '';
  if (!pkg) {
    throw new Error('Selector registry missing required "package" field');
  }
  if (!Array.isArray(parsed.profiles) || parsed.profiles.length === 0) {
    throw new Error('Selector registry must define at least one profile');
  }

  const profiles: SelectorProfile[] = parsed.profiles.map((entry, idx) => {
    if (!entry || typeof entry !== 'object') {
      throw new Error(`Selector profile at index ${idx} must be an object`);
    }
    const rec = entry as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id : `profile-${idx}`;
    const minVersionCode =
      typeof rec.minVersionCode === 'number' ? rec.minVersionCode : 0;
    const rawSelectors = rec.selectors;
    const selectors: Record<string, SelectorChain> = {};
    if (rawSelectors && typeof rawSelectors === 'object') {
      for (const [key, chain] of Object.entries(
        rawSelectors as Record<string, unknown>,
      )) {
        if (Array.isArray(chain)) {
          selectors[key] = chain as SelectorPredicate[];
        }
      }
    }
    return { id, minVersionCode, selectors };
  });

  return { package: pkg, profiles };
}

/**
 * Picks the profile with the highest minVersionCode <= versionCode.
 * If versionCode is null/undefined, picks the lowest matching (fallback) profile
 * unless a profile has minVersionCode 0, which matches directly.
 */
export function selectProfile(
  registry: SelectorRegistry,
  versionCode: number | null | undefined,
): SelectorProfile {
  const sorted = [...registry.profiles].sort(
    (a, b) => a.minVersionCode - b.minVersionCode,
  );
  const vc = versionCode ?? 0;
  let best = sorted[0]!;
  for (const profile of sorted) {
    if (profile.minVersionCode <= vc) {
      best = profile;
    }
  }
  return best;
}

/**
 * Compiles Java-style regex patterns (e.g. `(?i)^(send|send message)$` or `(?im)foo`)
 * into JS RegExp objects cleanly.
 */
export function compileSelectorRegex(pattern: string): RegExp {
  let source = pattern;
  const flagSet = new Set<string>();

  const prefixMatch = /^\(\?([imsuxU-]+)\)/.exec(source);
  if (prefixMatch) {
    const rawFlags = prefixMatch[1]!;
    const plusFlags = rawFlags.split('-')[0] ?? '';
    for (const ch of plusFlags) {
      if (ch === 'i' || ch === 'm' || ch === 's') {
        flagSet.add(ch);
      }
    }
    source = source.slice(prefixMatch[0].length);
  }

  // Handle inline (?i) toggles elsewhere by stripping them and enabling the flag globally
  // when safe for simple selector patterns.
  source = source.replace(/\(\?([ims]+)\)/g, (_m, f: string) => {
    for (const ch of f) {
      if (ch === 'i' || ch === 'm' || ch === 's') flagSet.add(ch);
    }
    return '';
  });

  return new RegExp(source, [...flagSet].join(''));
}

export function getScreenDimensions(root: UiNode): {
  width: number;
  height: number;
} {
  let maxRight = root.bounds.right;
  let maxBottom = root.bounds.bottom;

  const stack: UiNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.bounds.right > maxRight) maxRight = node.bounds.right;
    if (node.bounds.bottom > maxBottom) maxBottom = node.bounds.bottom;
    for (const child of node.children) stack.push(child);
  }

  return {
    width: maxRight > 0 ? maxRight : 1080,
    height: maxBottom > 0 ? maxBottom : 2400,
  };
}

export function matchesRegion(
  node: UiNode,
  region: SelectorPredicate['region'],
  screenHeight: number,
): boolean {
  if (!region || region === 'any') return true;
  if (screenHeight <= 0) return true;
  const centerY = (node.bounds.top + node.bounds.bottom) / 2;
  if (region === 'top_20') {
    return centerY <= screenHeight * 0.2;
  }
  if (region === 'bottom_25') {
    return centerY >= screenHeight * 0.75;
  }
  return true;
}

export function matchesPredicate(
  node: UiNode,
  predicate: SelectorPredicate,
  screenHeight: number,
): boolean {
  if (predicate.resourceId !== undefined) {
    if (node.resourceId !== predicate.resourceId) return false;
  }

  if (predicate.className !== undefined) {
    if (node.className !== predicate.className) return false;
  }

  if (predicate.clickable !== undefined) {
    if (node.clickable !== predicate.clickable) return false;
  }

  if (predicate.editable !== undefined) {
    if (node.editable !== predicate.editable) return false;
  }

  if (predicate.contentDescRegex !== undefined) {
    const desc = node.contentDesc ?? '';
    const re = compileSelectorRegex(predicate.contentDescRegex);
    if (!re.test(desc)) return false;
  }

  if (predicate.textRegex !== undefined) {
    const text = node.text ?? '';
    const re = compileSelectorRegex(predicate.textRegex);
    if (!re.test(text)) return false;
  }

  if (!matchesRegion(node, predicate.region, screenHeight)) {
    return false;
  }

  return true;
}

export function findAllNodes(
  root: UiNode,
  predicate: SelectorPredicate,
  screenHeight?: number,
): UiNode[] {
  const height = screenHeight ?? getScreenDimensions(root).height;
  const matches: UiNode[] = [];

  const visit = (node: UiNode): void => {
    if (matchesPredicate(node, predicate, height)) {
      matches.push(node);
    }
    for (const child of node.children) {
      visit(child);
    }
  };
  visit(root);
  return matches;
}

function findFirstMatchingChainEntry(
  root: UiNode,
  chain: SelectorChain,
): { predicate: SelectorPredicate; matches: UiNode[] } | null {
  if (chain.length === 0) return null;
  const { height } = getScreenDimensions(root);

  for (const predicate of chain) {
    const matches = findAllNodes(root, predicate, height);
    if (matches.length > 0) {
      return { predicate, matches };
    }
  }
  return null;
}

export function findNodesByChain(
  root: UiNode,
  chain: SelectorChain,
): UiNode[] {
  return findFirstMatchingChainEntry(root, chain)?.matches ?? [];
}

/**
 * Collects all matching nodes in pre-order tree order. When the chain defines
 * explicit `resourceId` predicates and at least one matches (e.g. both
 * `hatch-message-assistant` and `hatch-message-assistant-latest`), all
 * `resourceId` predicates are combined in tree order without falling back to
 * generic fallback predicates (such as `android.widget.TextView`).
 */
export function findAllNodesByChain(
  root: UiNode,
  chain: SelectorChain,
): UiNode[] {
  if (chain.length === 0) return [];
  const { height } = getScreenDimensions(root);

  const idPredicates = chain.filter((p) => p.resourceId !== undefined);
  if (idPredicates.length > 0) {
    const idMatches: UiNode[] = [];
    const visit = (node: UiNode): void => {
      if (idPredicates.some((p) => matchesPredicate(node, p, height))) {
        idMatches.push(node);
      }
      for (const child of node.children) {
        visit(child);
      }
    };
    visit(root);
    if (idMatches.length > 0) {
      return idMatches;
    }
  }

  for (const predicate of chain) {
    if (predicate.resourceId !== undefined) continue;
    const matches = findAllNodes(root, predicate, height);
    if (matches.length > 0) {
      return matches;
    }
  }
  return [];
}

export function findNodeByChain(
  root: UiNode,
  chain: SelectorChain,
): UiNode | null {
  const hit = findFirstMatchingChainEntry(root, chain);
  if (!hit) return null;
  return hit.predicate.pick === 'last'
    ? hit.matches[hit.matches.length - 1]!
    : hit.matches[0]!;
}

export function getSelectorChain(
  profile: SelectorProfile,
  name: string,
): SelectorChain {
  return profile.selectors[name] ?? [];
}

export function collectNodeTexts(node: UiNode): string[] {
  const parts: string[] = [];
  const visit = (n: UiNode): void => {
    if (n.text && n.text.trim().length > 0) {
      parts.push(n.text);
    }
    for (const child of n.children) {
      visit(child);
    }
  };
  visit(node);
  return parts;
}

export function extractNodeText(node: UiNode): string {
  return collectNodeTexts(node).join('\n').trim();
}
