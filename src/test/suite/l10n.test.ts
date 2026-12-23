import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';

const root = path.resolve(__dirname, '../../..');
const locales = ['ja', 'zh-cn'];
const gatewayDiagnostic = 'Gateway models must come from its filtered catalog; manual models are not supported.';

// The optional column selects the translated value from each row of a tuple table.
const lookupTables: Record<string, Record<string, [name: string, column?: number]>> = {
    'logic.ts': {
        'BUDGET_SCOPES[b.scope].label': ['BUDGET_SCOPES'],
        'BUDGET_SCOPES[state.effective.scope].label': ['BUDGET_SCOPES'],
        explanation: ['MODE_TEXT'],
        'MODE_TEXT[view.mode].short': ['MODE_TEXT'],
    },
    'modelInfo.ts': {
        'EFFORT_DESCRIPTIONS[effort]': ['EFFORT_DESCRIPTIONS'],
        'EFFORT_LABELS[effort]': ['EFFORT_LABELS'],
        'capabilityLines:label': ['MEDIA_MODALITIES', 0],
        'pricingTableMarkdown:label': ['rows', 1],
    },
    'panel.ts': {
        level: ['levels', 0],
        description: ['levels', 1],
        label: ['headers'],
    },
};

function readBundle(file: string): Record<string, string> {
    return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
}

function visit(node: ts.Node, callback: (child: ts.Node) => void): void {
    callback(node);
    ts.forEachChild(node, child => visit(child, callback));
}

function staticText(node: ts.Expression): string | undefined {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const left = staticText(node.left);
        const right = staticText(node.right);
        if (left !== undefined && right !== undefined) return left + right;
    }
}

function runtimeFiles(directory: string): string[] {
    return fs.readdirSync(path.join(root, 'src', directory), { withFileTypes: true }).flatMap(entry => {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory() && file !== 'test') return runtimeFiles(file);
        return entry.isFile() && file.endsWith('.ts') ? [file] : [];
    });
}

function runtimeKeys(): Set<string> {
    const keys = new Set<string>();
    for (const file of runtimeFiles('')) {
        const source = ts.createSourceFile(file, fs.readFileSync(path.join(root, 'src', file), 'utf8'),
            ts.ScriptTarget.Latest, true);
        const initializers = new Map<string, ts.Expression>();
        visit(source, node => {
            if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && ts.isIdentifier(node.name)
                && node.initializer) {
                initializers.set(node.name.text, node.initializer);
            }
            // Preserve the existing bundle entry while this diagnostic is referenced by the registry.
            if (file === 'connections.ts' && ts.isStringLiteralLike(node) && node.text === gatewayDiagnostic) {
                keys.add(node.text);
            }
        });

        function collectMessage(node: ts.Expression, call: ts.CallExpression): void {
            const literal = staticText(node);
            if (literal !== undefined) {
                keys.add(literal);
                return;
            }
            if (ts.isConditionalExpression(node)) {
                collectMessage(node.whenTrue, call);
                collectMessage(node.whenFalse, call);
                return;
            }
            if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
                collectMessage(node.left, call);
                collectMessage(node.right, call);
                return;
            }
            const expression = node.getText(source).replace(/\s/g, '');
            // The host forwards already collected keys. Unknown catalog efforts have no fixed key.
            if ((file === 'extension.ts' && call.expression.getText(source) === 'vscode.l10n.t'
                && expression === 'message')
                || (file === 'modelInfo.ts' && expression === 'effort.charAt(0).toUpperCase()+effort.slice(1)')) return;

            let lookup = expression;
            if (file === 'modelInfo.ts' && expression === 'label') {
                let enclosing: ts.Node = call.parent;
                while (!ts.isFunctionDeclaration(enclosing) && enclosing.parent) enclosing = enclosing.parent;
                assert.ok(ts.isFunctionDeclaration(enclosing) && enclosing.name);
                lookup = `${enclosing.name.text}:label`;
            }
            const table = lookupTables[file]?.[lookup];
            if (table) {
                const [name, column] = table;
                const initializer = initializers.get(name);
                assert.ok(initializer, `${file} is missing the ${name} lookup table`);
                if (column === undefined) {
                    visit(initializer, child => {
                        if (ts.isStringLiteralLike(child)) keys.add(child.text);
                    });
                } else {
                    const array = ts.isAsExpression(initializer) ? initializer.expression : initializer;
                    assert.ok(ts.isArrayLiteralExpression(array), `${file}:${name} must be an array`);
                    for (const row of array.elements) {
                        assert.ok(ts.isArrayLiteralExpression(row) && row.elements[column],
                            `${file}:${name} needs column ${column}`);
                        collectMessage(row.elements[column], call);
                    }
                }
                return;
            }

            const initializer = initializers.get(expression);
            const value = initializer && staticText(initializer);
            const { line } = source.getLineAndCharacterOfPosition(call.getStart(source));
            assert.ok(value !== undefined,
                `${file}:${line + 1} has an untracked translation key: ${node.getText(source)}`);
            keys.add(value);
        }

        visit(source, node => {
            if (!ts.isCallExpression(node)) return;
            const callee = node.expression.getText(source);
            if (callee === 't' || callee === 'vscode.l10n.t') {
                collectMessage(node.arguments[0], node);
            }
        });
    }
    return keys;
}

function assertKeys(file: string, expected: Set<string>): void {
    const actual = new Set(Object.keys(readBundle(file)));
    assert.deepEqual({
        missing: [...expected].filter(key => !actual.has(key)).sort(),
        unexpected: [...actual].filter(key => !expected.has(key)).sort(),
    }, { missing: [], unexpected: [] }, file);
}

const runtimeBundle = (locale: string): string => `l10n/bundle.l10n.${locale}.json`;
const placeholderIndices = (text: string): string[] =>
    Array.from(text.matchAll(/\{(\d+)\}/g), match => match[1]).sort();

suite('Localization parity', () => {
    test('all manifest bundles match the package placeholders', () => {
        const manifest = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
        const keys = new Set(Array.from(manifest.matchAll(/%([\w.-]+)%/g), match => match[1]));
        for (const file of ['package.nls.json', ...locales.map(locale => `package.nls.${locale}.json`)]) {
            assertKeys(file, keys);
        }
    });

    test('runtime bundles contain the same keys', () => {
        assertKeys(runtimeBundle('zh-cn'), new Set(Object.keys(readBundle(runtimeBundle('ja')))));
    });

    test('runtime translations preserve placeholder indices', () => {
        for (const locale of locales) {
            for (const [key, translation] of Object.entries(readBundle(runtimeBundle(locale)))) {
                assert.deepEqual(placeholderIndices(translation), placeholderIndices(key), `${locale}: ${key}`);
            }
        }
    });

    test('runtime bundles have every source key and no orphaned keys', () => {
        const keys = runtimeKeys();
        for (const locale of locales) assertKeys(runtimeBundle(locale), keys);
    });
});
