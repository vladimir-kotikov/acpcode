import functional from "eslint-plugin-functional";
import preferArrowFunctions from "eslint-plugin-prefer-arrow-functions";
import typescriptEslint from "typescript-eslint";

export default [
  {
    files: ["**/*.ts"],
  },
  {
    plugins: {
      "@typescript-eslint": typescriptEslint.plugin,
      "prefer-arrow-functions": preferArrowFunctions,
      functional,
    },

    languageOptions: {
      parser: typescriptEslint.parser,
      ecmaVersion: 2022,
      sourceType: "module",
      parserOptions: {
        projectService: true,
      },
    },

    rules: {
      "@typescript-eslint/no-unsafe-type-assertion": "error",
      "@typescript-eslint/naming-convention": [
        "warn",
        {
          selector: "import",
          format: ["camelCase", "PascalCase"],
        },
      ],
      "prefer-arrow-functions/prefer-arrow-functions": [
        "warn",
        {
          allowedNames: [],
          allowNamedFunctions: false,
          allowObjectProperties: false,
          classPropertiesAllowed: true,
          disallowPrototype: false,
          returnStyle: "implicit",
          singleReturnOnly: false,
        },
      ],
      "functional/no-loop-statements": "warn",
      "functional/no-conditional-statements": [
        "warn",
        {
          allowReturningBranches: "ifExhaustive",
        },
      ],
      "functional/prefer-property-signatures": "warn",
      "functional/prefer-tacit": "warn",
      // A reassignable callback gets captured by value by whatever it's passed
      // to (and prefer-tacit's fix makes that worse); close over the target.
      "no-restricted-syntax": [
        "warn",
        {
          selector:
            "VariableDeclaration[kind='let'] > VariableDeclarator:matches([definite=true], [init.type=/^(Arrow)?FunctionExpression$/])",
          message:
            "Late-bound callback: close over what it calls instead of reassigning it.",
        },
      ],
      curly: "warn",
      eqeqeq: "warn",
      "no-throw-literal": "warn",
      semi: "warn",
    },
  },
  {
    // Fixtures are partial on purpose, and tests reach into internals.
    files: ["**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-unsafe-type-assertion": "off",
    },
  },
];
