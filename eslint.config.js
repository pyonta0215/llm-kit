import tseslint from 'typescript-eslint';

/**
 * テストの書き方の約束を止める、少数の規則（pyonta0215/dandori#70 と同じ）。整形や書き方の好みは扱わない。
 * テスト以外のファイルには規則を掛けていない。規則を足すときは、何の事故を止めるのかをここに書く。
 */
const TEST_FILES = ['**/test/**/*.{ts,tsx,js,mjs}', '**/*.test.{ts,tsx,js,mjs}'];

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', '**/cdk.out/**', '**/coverage/**', '**/.aws-sam/**'] },
  {
    // テストを再実行・sleep・skip で通さない（pyonta0215/dandori#70 と同じ規則）。
    // 揺れるテストは、条件を待つか時計を進める（vi.useFakeTimers・node:test の mock.timers）。原因が分からなければ消し、理由を PR に書く。
    files: TEST_FILES,
    languageOptions: { parser: tseslint.parser },
    rules: {
      'no-restricted-syntax': ['error',
        {
          // it.only(…)、it.concurrent.only(…)、it.each(cases).only(…) のように一段深い書き方も止める
          selector: "MemberExpression[property.name=/^(only|skip|skipIf|runIf|todo|fails)$/]:matches([object.name=/^(it|test|describe|suite|bench)$/], [object.object.name=/^(it|test|describe|suite|bench)$/], [object.callee.object.name=/^(it|test|describe|suite|bench)$/])",
          message: 'テストを飛ばす・絞る書き方は残さない。直すか、消して理由を PR に書く。',
        },
        {
          selector: "CallExpression[callee.name=/^(xit|xtest|xdescribe|fit|fdescribe)$/]",
          message: 'テストを飛ばす・絞る書き方は残さない。直すか、消して理由を PR に書く。',
        },
        {
          selector: "CallExpression[callee.name=/^(setTimeout|setInterval)$/]",
          message: '実時間で待たない。条件を待つか、時計を進める（vi.useFakeTimers・mock.timers）。',
        },
        {
          // it('…', { retry: 3 }) や node:test の test('…', { skip: true })
          selector: "CallExpression[callee.name=/^(it|test|describe|suite)$/] > ObjectExpression > Property[key.name=/^(retry|repeats|skip|only|todo)$/]",
          message: 'テストを再実行・skip・only で通さない。揺れる原因を直す。',
        },
        {
          selector: "CallExpression[callee.object.name=/^(it|test|describe|suite)$/] > ObjectExpression > Property[key.name=/^(retry|repeats|skip|only|todo)$/]",
          message: 'テストを再実行・skip・only で通さない。揺れる原因を直す。',
        },
      ],
    },
  },
  {
    // vitest の設定でも、まとめて再実行させない・.only を許さない。
    files: ['**/vitest.config.{ts,mts,js,mjs}', '**/vitest.workspace.{ts,mts,js,mjs}', '**/vite.config.{ts,mts,js,mjs}'],
    languageOptions: { parser: tseslint.parser },
    rules: {
      'no-restricted-syntax': ['error',
        { selector: "Property[key.name=/^(retry|repeats|allowOnly)$/]", message: 'テストを再実行や .only で通さない。揺れる原因を直す。' },
      ],
    },
  },
);
