import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript-classic";

export interface BoundaryViolation { line: number; column: number; message: string }

export function configBoundaryViolations(path: string, text: string): BoundaryViolation[] {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const violations: BoundaryViolation[] = [];
  const context = path === "src/cli/context.ts";
  const mutable = context || path === "src/cli/args.ts";
  const protectedFields = new Set(["model", "ruleSettings", "at"]);
  const restrictedImports: Record<string, Set<string>> = {
    config: new Set(["loadConfig", "applyConfig", "bindApiKeyEnv", "resolveModel", "resolveModelSelection"]),
    model: new Set(["createModelClient"]),
  };
  const constructors = new Set<string>();
  const namespaces = new Map<string, string>();
  const providers: Record<string, string> = { jev: "Jev", gemini: "Gemini", openrouter: "OpenRouter" };
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.importClause?.isTypeOnly) continue;
    const provider = providers[statement.moduleSpecifier.text.match(/(?:^|\/)(jev|gemini|openrouter)(?:\.[cm]?[jt]s)?$/)?.[1] ?? ""];
    const bindings = statement.importClause?.namedBindings;
    if (!provider || !bindings) continue;
    if (ts.isNamespaceImport(bindings)) namespaces.set(bindings.name.text, provider);
    else for (const item of bindings.elements) if (!item.isTypeOnly && (item.propertyName ?? item.name).text === provider) constructors.add(item.name.text);
  }
  const add = (node: ts.Node, message: string) => {
    const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file));
    violations.push({ line: line + 1, column: character + 1, message });
  };
  const name = (node: ts.Node | undefined): string | undefined => {
    if (!node) return undefined;
    if (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isComputedPropertyName(node)) return name(node.expression);
    return undefined;
  };
  const member = (node: ts.Node): string | undefined => ts.isPropertyAccessExpression(node) ? node.name.text
    : ts.isElementAccessExpression(node) ? name(node.argumentExpression) : undefined;
  const object = (node: ts.Node): ts.Expression | undefined => ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) ? node.expression : undefined;
  const protectedPath = (node: ts.Node): boolean => protectedFields.has(member(node) ?? "") || !!object(node) && protectedPath(object(node)!);
  const protectedProperty = (node: ts.ObjectLiteralElementLike): boolean => protectedFields.has(name(node.name) ?? "");
  const visit = (node: ts.Node) => {
    if (!context && ts.isNewExpression(node) && (constructors.has(name(node.expression) ?? "")
      || member(node.expression) !== undefined && namespaces.get(name(object(node.expression)) ?? "") === member(node.expression))) {
      add(node, "Create configured clients through cli/context.ts.");
    }
    if (!context && (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const source = node.moduleSpecifier.text;
      const restricted = restrictedImports[source.match(/(?:^|\/)(config|model)(?:\.[cm]?[jt]s)?$/)?.[1] ?? ""];
      const clause = ts.isImportDeclaration(node) ? node.importClause : node.exportClause;
      const typeOnly = ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly;
      if (!typeOnly && restricted) {
        const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
        if (!bindings || ts.isNamespaceImport(bindings) || ts.isNamespaceExport(bindings)) {
          add(node, "Use named imports and resolve settings through cli/context.ts.");
        } else for (const item of bindings.elements) {
          if (!item.isTypeOnly && restricted.has((item.propertyName ?? item.name).text)) add(item, "Resolve settings and create configured clients through cli/context.ts.");
        }
      }
      if (!typeOnly && (source === "node:process" || source === "process") && clause) add(node, "Read configuration environment variables in cli/context.ts.");
    }
    if (!context && ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || name(node.expression) === "require")) {
      const source = name(node.arguments[0]) ?? "";
      if (/(?:^|\/)(?:config|model|jev|gemini|openrouter)(?:\.[cm]?[jt]s)?$/.test(source) || /^(?:node:)?process$/.test(source)) {
        add(node, "Use the configuration entry points in cli/context.ts.");
      }
    }
    if (!context && member(node) === "env" && name(object(node)) === "process") {
      if (path !== "src/cli/main.ts" || member(node.parent) !== "NO_COLOR") add(node, "Read configuration environment variables in cli/context.ts.");
    }
    if (!context && ts.isVariableDeclaration(node) && name(node.initializer) === "process" && ts.isObjectBindingPattern(node.name)
      && node.name.elements.some(element => name(element.propertyName ?? element.name) === "env" || element.dotDotDotToken)) {
      add(node, "Read configuration environment variables in cli/context.ts.");
    }
    if (!mutable) {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment && protectedPath(node.left)) {
        add(node, "Resolved model and rule settings are read-only.");
      }
      if (ts.isDeleteExpression(node) && protectedPath(node.expression)) add(node, "Resolved model and rule settings are read-only.");
      if (ts.isObjectLiteralExpression(node) && node.properties.some(ts.isSpreadAssignment) && node.properties.some(protectedProperty)) {
        add(node, "Resolve model and rule setting overrides in cli/context.ts.");
      }
      if (ts.isCallExpression(node) && name(object(node.expression)) === "Object") {
        const method = member(node.expression);
        const target = node.arguments[0], protectedTarget = target !== undefined && protectedPath(target);
        if (method === "assign" && (protectedTarget || node.arguments.slice(1).some(arg => !ts.isObjectLiteralExpression(arg) || arg.properties.some(p => ts.isSpreadAssignment(p) || protectedProperty(p))))
          || method === "defineProperty" && (protectedTarget || protectedFields.has(name(node.arguments[1]) ?? ""))
          || method === "defineProperties") add(node, "Resolve model and rule setting overrides in cli/context.ts.");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return violations;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.cwd(), directory = join(root, "src/cli");
  let count = 0;
  for (const entry of readdirSync(directory, { recursive: true, encoding: "utf8" }).filter(path => path.endsWith(".ts")).sort()) {
    const path = join(directory, entry), relativePath = relative(root, path).split(sep).join("/");
    for (const violation of configBoundaryViolations(relativePath, readFileSync(path, "utf8"))) {
      process.stderr.write(`${relativePath}:${violation.line}:${violation.column}: ${violation.message}\n`);
      count += 1;
    }
  }
  process.stdout.write(`configuration boundaries: ${count} violation(s)\n`);
  process.exitCode = count ? 1 : 0;
}
