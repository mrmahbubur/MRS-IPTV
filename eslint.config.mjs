import firebaseRulesPlugin from '@firebase/eslint-plugin-security-rules';

export default [
  {
    ignores: ['dist/**/*', 'scripts/archive/**/*']
  },
  firebaseRulesPlugin.configs['flat/recommended']
];
