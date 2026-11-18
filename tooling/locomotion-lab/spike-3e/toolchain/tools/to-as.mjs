// Prototype: plain SDK7-style TypeScript movement cell -> AssemblyScript source, plus creator-facing lint for
// what cannot be rewritten. Uses the TypeScript checker for every type decision.
//   node tools/to-as.mjs <creator.ts> <outDir> [--lint-only] [--tsconfig path] [--json]
import ts from 'typescript'
import fs from 'node:fs'
import path from 'node:path'

const f = ts.factory
const MATH_AS = '__AS_MATH__'
const MOVEMENT_AS = '__AS_MOVEMENT__'

export function convert({ entry, tsconfig, lintOnly = false, files: onlyFiles }) {
  const cfg = ts.getParsedCommandLineOfConfigFile(tsconfig, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} })
  const rootNames = onlyFiles || [entry]
  const program = ts.createProgram({ rootNames, options: { ...cfg.options, noEmit: true } })
  const checker = program.getTypeChecker()
  const diags = []
  const out = []
  const creatorFiles = program
    .getSourceFiles()
    .filter((sf) => !sf.isDeclarationFile && !sf.fileName.includes('node_modules') && !sf.fileName.includes('/sdk/'))
  for (const sf of creatorFiles) {
    const r = convertFile(sf, checker, diags, lintOnly)
    out.push({ path: sf.fileName, text: r })
  }
  return { files: out, diags }
}

function convertFile(sf, checker, diags, lintOnly) {
  const T = ts.TypeFlags
  const report = (node, rule, kind, message) => {
    const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
    diags.push({ file: path.basename(sf.fileName), line: line + 1, col: character + 1, rule, kind, message })
  }
  const synth = new Map() // structural key -> { name, props: [{name, typeNode, init}], getType }
  const synthByName = new Map()
  const optNumberSyms = new Set()
  const usedSdk = new Set()
  const usedMath = new Set()
  let tmp = 0

  const isFromMath = (sym) => !!sym?.declarations?.some((d) => d.getSourceFile().fileName.includes('ecs-math'))
  const isCreatorOrSdk = (sym) =>
    !!sym?.declarations?.some((d) => {
      const fn = d.getSourceFile().fileName
      return !fn.includes('node_modules') || fn.includes('/sdk/')
    })
  const ref = (n, args) => f.createTypeReferenceNode(n, args)
  const nullish = (t) => (t.flags & (T.Undefined | T.Null | T.Void)) !== 0

  function propNames(t) {
    return checker.getPropertiesOfType(t).map((p) => p.name)
  }

  function mathName(t) {
    const names = propNames(t).sort().join(',')
    const sym = t.aliasSymbol || t.getSymbol()
    if (!isFromMath(sym) && !isFromMath(t.getSymbol())) return null
    if (names === 'x,y,z') return 'Vector3'
    if (names === 'w,x,y,z') return 'Quaternion'
    return null
  }

  // TS type -> AS type node. `hint` names a synthesized class for anonymous object types.
  function mapType(t, at, hint = 'Obj') {
    if (t.flags & T.NumberLike) return ref('f64')
    if (t.flags & T.BooleanLike) return ref('bool')
    if (t.flags & T.StringLike) return ref('string')
    if (t.flags & (T.Void | T.Undefined)) return f.createKeywordTypeNode(ts.SyntaxKind.VoidKeyword)
    if (t.flags & (T.Any | T.Unknown)) {
      report(at, 'no-any', 'error', `type '${checker.typeToString(t)}' has no fixed layout; give it a concrete type`)
      return ref('f64')
    }
    if (t.isUnion()) {
      const parts = t.types.filter((x) => !nullish(x))
      const isNullable = parts.length !== t.types.length
      if (parts.every((p) => p.flags & T.StringLike)) return isNullable ? f.createUnionTypeNode([ref('string'), f.createLiteralTypeNode(f.createNull())]) : ref('string')
      if (parts.every((p) => p.flags & T.BooleanLike)) {
        if (isNullable) report(at, 'optional-boolean', 'rewrite', 'optional boolean -> bool (absent = false)')
        return ref('bool')
      }
      if (parts.every((p) => p.flags & T.NumberLike)) return ref('f64') // optional number: NaN means "absent"
      if (parts.length === 1 && isNullable) return f.createUnionTypeNode([mapType(parts[0], at, hint), f.createLiteralTypeNode(f.createNull())])
      report(at, 'no-union', 'error', `union type '${checker.typeToString(t)}' cannot be compiled; use one type (or a string tag + one shape)`)
      return ref('f64')
    }
    if (t.flags & T.Object) {
      const m = mathName(t)
      if (m) {
        usedMath.add(m)
        return ref(m)
      }
      if (checker.isArrayType(t) || (t.getSymbol()?.name === 'ReadonlyArray')) {
        const el = checker.getTypeArguments(t)[0] ?? t.typeArguments?.[0]
        return ref('Array', [mapType(el, at, hint)])
      }
      if (checker.isTupleType(t)) {
        report(at, 'no-tuple', 'error', 'tuples are not supported; use an object with named fields')
        return ref('f64')
      }
      const sigs = t.getCallSignatures()
      if (sigs.length) {
        const s = sigs[0]
        return f.createFunctionTypeNode(
          undefined,
          s.getParameters().map((p) => f.createParameterDeclaration(undefined, undefined, p.name, undefined, mapType(checker.getTypeOfSymbolAtLocation(p, at), at))),
          mapType(s.getReturnType(), at),
        )
      }
      const sym = t.aliasSymbol && t.aliasSymbol.name !== 'Record' ? t.aliasSymbol : t.getSymbol()
      if (sym && isCreatorOrSdk(sym) && sym.name !== '__type' && sym.name !== '__object' && /^[A-Za-z_]\w*$/.test(sym.name)) {
        const d = sym.declarations?.[0]
        if (d && (ts.isInterfaceDeclaration(d) || ts.isClassDeclaration(d) || ts.isTypeAliasDeclaration(d))) {
          if (d.getSourceFile().fileName.includes('/sdk/')) usedSdk.add(sym.name)
          return ref(sym.name)
        }
      }
      return ref(synthesize(t, at, hint))
    }
    report(at, 'type', 'error', `unsupported type '${checker.typeToString(t)}'`)
    return ref('f64')
  }

  function defaultInit(t) {
    if (t.flags & T.NumberLike) return f.createNumericLiteral(0)
    if (t.flags & T.BooleanLike) return f.createFalse()
    if (t.flags & T.StringLike) return f.createStringLiteral('')
    if (t.isUnion()) {
      const parts = t.types.filter((x) => !nullish(x))
      if (parts.every((p) => p.flags & T.NumberLike)) return parts.length === t.types.length ? f.createNumericLiteral(0) : f.createIdentifier('NaN')
      if (parts.every((p) => p.flags & T.BooleanLike)) return f.createFalse()
      if (parts.length !== t.types.length) return f.createNull()
      if (parts.every((p) => p.flags & T.StringLike)) return f.createStringLiteral('')
    }
    if (checker.isArrayType(t)) return f.createArrayLiteralExpression([])
    return null // reference: definite assignment
  }

  function fieldsOf(t, at) {
    return checker.getPropertiesOfType(t).map((p) => {
      const pt = checker.getTypeOfSymbolAtLocation(p, at)
      const opt = (p.flags & ts.SymbolFlags.Optional) !== 0
      if (opt && pt.isUnion() && pt.types.filter((x) => !nullish(x)).every((x) => x.flags & T.NumberLike)) optNumberSyms.add(p)
      return { name: p.name, type: pt, typeNode: mapType(pt, at, p.name[0].toUpperCase() + p.name.slice(1)), init: defaultInit(pt) }
    })
  }

  function synthesize(t, at, hint) {
    const props = checker.getPropertiesOfType(t)
    const key = props.map((p) => p.name + ':' + checker.typeToString(checker.getTypeOfSymbolAtLocation(p, at))).join(';')
    if (synth.has(key)) return synth.get(key).name
    let name = '__' + hint.replace(/[^\w]/g, '')
    while (synthByName.has(name)) name += '_'
    const entry = { name, fields: null, needGet: null }
    synth.set(key, entry)
    synthByName.set(name, entry)
    entry.fields = fieldsOf(t, at)
    if (props.some((p) => p.flags & ts.SymbolFlags.Method)) report(at, 'object-methods', 'error', 'object literal with methods: use plain functions')
    return name
  }

  function classDecl(name, fields, exported, needGet) {
    const members = fields.map((fl) =>
      f.createPropertyDeclaration(
        undefined,
        fl.name,
        fl.init ? undefined : f.createToken(ts.SyntaxKind.ExclamationToken),
        fl.typeNode,
        fl.init ?? undefined,
      ),
    )
    if (needGet) {
      const k = f.createIdentifier('k')
      const ifs = fields.map((fl) =>
        f.createIfStatement(f.createBinaryExpression(k, ts.SyntaxKind.EqualsEqualsToken, f.createStringLiteral(fl.name)), f.createReturnStatement(f.createPropertyAccessExpression(f.createThis(), fl.name))),
      )
      ifs.push(f.createExpressionStatement(f.createCallExpression(f.createIdentifier('unreachable'), undefined, [])))
      ifs.push(f.createReturnStatement(f.createPropertyAccessExpression(f.createThis(), fields[0].name)))
      members.push(f.createMethodDeclaration(undefined, undefined, 'get', undefined, undefined, [f.createParameterDeclaration(undefined, undefined, 'k', undefined, ref('string'))], needGet, f.createBlock(ifs, true)))
    }
    return f.createClassDeclaration(exported ? [f.createModifier(ts.SyntaxKind.ExportKeyword)] : undefined, name, undefined, undefined, members)
  }

  // ---- helpers ------------------------------------------------------------------------------
  const isSimple = (e) => ts.isIdentifier(e) || (ts.isPropertyAccessExpression(e) && isSimple(e.expression)) || e.kind === ts.SyntaxKind.ThisKeyword
  const enclosingFn = (n) => {
    for (let p = n.parent; p; p = p.parent) if (ts.isFunctionLike(p)) return p
    return null
  }
  function captures(fn) {
    const caps = new Set()
    const visit = (n) => {
      if (ts.isIdentifier(n)) {
        const s = checker.getSymbolAtLocation(n)
        const d = s?.valueDeclaration
        if (d && d.getSourceFile() === sf && !(d.pos >= fn.pos && d.end <= fn.end)) {
          const owner = enclosingFn(d)
          if (owner && owner !== fn) caps.add(n.text)
        }
      }
      ts.forEachChild(n, visit)
    }
    ts.forEachChild(fn, visit)
    return [...caps]
  }
  const symOf = (e) => checker.getSymbolAtLocation(ts.isPropertyAccessExpression(e) ? e.name : e)
  const isOptNum = (e) => {
    const s = (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e)) && symOf(e)
    if (!s) return false
    if (optNumberSyms.has(s)) return true
    const d = s.valueDeclaration
    if (!d) return false
    const t = checker.getTypeOfSymbolAtLocation(s, d)
    const hit = t.isUnion() && t.types.some(nullish) && t.types.filter((x) => !nullish(x)).every((x) => x.flags & T.NumberLike)
    if (hit) optNumberSyms.add(s)
    return hit
  }
  const isUndef = (e) => (ts.isIdentifier(e) && e.text === 'undefined') || e.kind === ts.SyntaxKind.NullKeyword
  const isNaNCall = (e) => f.createCallExpression(f.createIdentifier('isNaN'), undefined, [e])
  const typeAt = (n) => checker.getTypeAtLocation(n)
  const nullableDeclared = (e) => {
    const s = symOf(e)
    const d = s?.valueDeclaration
    if (!d) return false
    const t = checker.getTypeOfSymbolAtLocation(s, d)
    return t.isUnion() && t.types.some(nullish) && t.types.some((x) => x.flags & T.Object)
  }

  // ---- array callback lowering (closures -> loops) -------------------------------------------
  const ARRAY_METHODS = new Set(['forEach', 'filter', 'some', 'every', 'find', 'map'])
  function callbackOf(call) {
    if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return null
    const m = call.expression.name.text
    if (!ARRAY_METHODS.has(m) || call.arguments.length !== 1) return null
    const cb = call.arguments[0]
    if (!(ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) return null
    if (!checker.isArrayType(typeAt(call.expression.expression)) && !typeAt(call.expression.expression).getSymbol()?.name?.includes('Array')) return null
    if (cb.parameters.length > 2 || cb.parameters.some((p) => !ts.isIdentifier(p.name))) return null
    let pred = null
    if (!ts.isBlock(cb.body)) pred = cb.body
    else if (m !== 'forEach' && cb.body.statements.length === 1 && ts.isReturnStatement(cb.body.statements[0])) pred = cb.body.statements[0].expression
    if (m !== 'forEach' && !pred) return null
    return { m, arr: call.expression.expression, cb, pred }
  }

  function lowerArrayCall(info, target /* identifier name or null */, visit, declKind) {
    const { m, arr, cb, pred } = info
    const stmts = []
    let arrExpr = visit(arr)
    if (!isSimple(arr)) {
      const n = `__arr${tmp++}`
      stmts.push(constDecl(n, mapType(typeAt(arr), arr), arrExpr))
      arrExpr = f.createIdentifier(n)
    }
    const i = `__i${tmp++}`
    const elT = mapType(checker.getTypeOfSymbolAtLocation(checker.getSymbolAtLocation(cb.parameters[0].name), cb), cb)
    const body = [constDecl(cb.parameters[0].name.text, elT, f.createElementAccessExpression(arrExpr, f.createIdentifier(i)))]
    if (cb.parameters[1]) body.push(constDecl(cb.parameters[1].name.text, ref('i32'), f.createIdentifier(i)))
    const tgt = target && f.createIdentifier(target)
    const p = pred && visit(pred)
    const el = f.createIdentifier(cb.parameters[0].name.text)
    switch (m) {
      case 'forEach':
        if (ts.isBlock(cb.body)) {
          loweringForEach++
          body.push(...cb.body.statements.flatMap((s) => lowerStatement(s, visit)))
          loweringForEach--
        } else body.push(f.createExpressionStatement(visit(cb.body)))
        break
      case 'filter':
        stmts.push(varDecl(target, mapType(typeAt(info.call), info.call), f.createNewExpression(mapType(typeAt(info.call), info.call).typeName ? f.createIdentifier('Array') : f.createIdentifier('Array'), [elT], []), declKind))
        body.push(f.createIfStatement(p, f.createExpressionStatement(f.createCallExpression(f.createPropertyAccessExpression(tgt, 'push'), undefined, [el]))))
        break
      case 'map': {
        const rt = mapType(typeAt(info.call), info.call)
        stmts.push(varDecl(target, rt, f.createNewExpression(f.createIdentifier('Array'), rt.typeArguments, []), declKind))
        body.push(f.createExpressionStatement(f.createCallExpression(f.createPropertyAccessExpression(tgt, 'push'), undefined, [p])))
        break
      }
      case 'some':
      case 'every':
        stmts.push(varDecl(target, ref('bool'), m === 'some' ? f.createFalse() : f.createTrue(), 'let'))
        body.push(
          f.createIfStatement(
            m === 'some' ? p : f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, f.createParenthesizedExpression(p)),
            f.createBlock([f.createExpressionStatement(f.createAssignment(tgt, m === 'some' ? f.createTrue() : f.createFalse())), f.createBreakStatement()]),
          ),
        )
        break
      case 'find':
        stmts.push(varDecl(target, f.createUnionTypeNode([elT, f.createLiteralTypeNode(f.createNull())]), f.createNull(), 'let'))
        body.push(f.createIfStatement(p, f.createBlock([f.createExpressionStatement(f.createAssignment(tgt, el)), f.createBreakStatement()])))
        break
    }
    stmts.push(
      f.createForStatement(
        f.createVariableDeclarationList([f.createVariableDeclaration(i, undefined, ref('i32'), f.createNumericLiteral(0))], ts.NodeFlags.Let),
        f.createBinaryExpression(f.createIdentifier(i), ts.SyntaxKind.LessThanToken, f.createPropertyAccessExpression(arrExpr, 'length')),
        f.createPostfixIncrement(f.createIdentifier(i)),
        f.createBlock(body, true),
      ),
    )
    report(info.call, 'closure-to-loop', 'rewrite', `${m}(callback) lowered to a loop`)
    return stmts
  }
  let loweringForEach = 0
  const constDecl = (name, type, init) => f.createVariableStatement(undefined, f.createVariableDeclarationList([f.createVariableDeclaration(name, undefined, type, init)], ts.NodeFlags.Const))
  const varDecl = (name, type, init, kind) =>
    f.createVariableStatement(undefined, f.createVariableDeclarationList([f.createVariableDeclaration(name, undefined, type, init)], kind === 'const' ? ts.NodeFlags.Const : ts.NodeFlags.Let))

  // statement -> statements (destructuring, array callbacks, for-of, console)
  function lowerStatement(s, visit) {
    if (ts.isVariableStatement(s)) {
      const out = []
      const kind = s.declarationList.flags & ts.NodeFlags.Const ? 'const' : 'let'
      for (const d of s.declarationList.declarations) {
        if (d.initializer && ts.isIdentifier(d.name)) {
          const info = callbackOf(d.initializer)
          if (info && info.m !== 'forEach') {
            info.call = d.initializer
            out.push(...lowerArrayCall(info, d.name.text, visit, kind))
            continue
          }
        }
        if (ts.isObjectBindingPattern(d.name) || ts.isArrayBindingPattern(d.name)) {
          report(d.name, 'destructuring', 'rewrite', 'destructuring expanded to temporaries')
          if (ts.isArrayBindingPattern(d.name) && d.initializer && ts.isArrayLiteralExpression(d.initializer) && d.initializer.elements.length >= d.name.elements.length) {
            d.name.elements.forEach((el, k) => {
              if (ts.isBindingElement(el) && ts.isIdentifier(el.name))
                out.push(varDecl(el.name.text, mapType(typeAt(el.name), el), visit(d.initializer.elements[k]), kind))
            })
            continue
          }
          const tn = `__d${tmp++}`
          out.push(constDecl(tn, mapType(typeAt(d.initializer), d.initializer, 'Destructured'), visit(d.initializer)))
          d.name.elements.forEach((el, k) => {
            if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name) || el.dotDotDotToken) {
              report(el, 'destructuring-rest', 'error', 'nested / rest destructuring is not supported')
              return
            }
            const key = ts.isArrayBindingPattern(d.name) ? null : (el.propertyName ?? el.name).text
            const acc = key ? f.createPropertyAccessExpression(f.createIdentifier(tn), key) : f.createElementAccessExpression(f.createIdentifier(tn), k)
            out.push(varDecl(el.name.text, mapType(typeAt(el.name), el), acc, kind))
          })
          continue
        }
        out.push(f.createVariableStatement(s.modifiers, f.createVariableDeclarationList([visit(d)], s.declarationList.flags)))
      }
      return out
    }
    if (ts.isExpressionStatement(s)) {
      const info = callbackOf(s.expression)
      if (info && info.m === 'forEach') {
        info.call = s.expression
        return lowerArrayCall(info, null, visit, 'const')
      }
      if (ts.isCallExpression(s.expression) && ts.isPropertyAccessExpression(s.expression.expression) && ts.isIdentifier(s.expression.expression.expression) && s.expression.expression.expression.text === 'console') {
        report(s, 'console', 'warn', 'console output is dropped inside the movement cell')
        return []
      }
    }
    if (ts.isForOfStatement(s) && ts.isVariableDeclarationList(s.initializer) && ts.isIdentifier(s.initializer.declarations[0].name)) {
      const i = `__i${tmp++}`
      let arrExpr = visit(s.expression)
      const pre = []
      if (!isSimple(s.expression)) {
        const n = `__arr${tmp++}`
        pre.push(constDecl(n, mapType(typeAt(s.expression), s.expression), arrExpr))
        arrExpr = f.createIdentifier(n)
      }
      const name = s.initializer.declarations[0].name
      const body = [constDecl(name.text, mapType(typeAt(name), name), f.createElementAccessExpression(arrExpr, f.createIdentifier(i)))]
      body.push(...(ts.isBlock(s.statement) ? s.statement.statements.flatMap((x) => lowerStatement(x, visit)) : lowerStatement(s.statement, visit)))
      report(s, 'for-of', 'rewrite', 'for-of lowered to an indexed loop')
      return [
        ...pre,
        f.createForStatement(
          f.createVariableDeclarationList([f.createVariableDeclaration(i, undefined, ref('i32'), f.createNumericLiteral(0))], ts.NodeFlags.Let),
          f.createBinaryExpression(f.createIdentifier(i), ts.SyntaxKind.LessThanToken, f.createPropertyAccessExpression(arrExpr, 'length')),
          f.createPostfixIncrement(f.createIdentifier(i)),
          f.createBlock(body, true),
        ),
      ]
    }
    if (ts.isTryStatement(s)) report(s, 'no-try', 'error', 'try/catch is not available: validate inputs instead of catching')
    if (ts.isReturnStatement(s) && loweringForEach > 0 && !s.expression) return [f.createContinueStatement()]
    const v = visit(s)
    return v ? [v] : []
  }


  // ---- optional chains: a?.b.c -> guards (a != null) + value a!.b.c, shaped by the use site --------
  const chainTop = (n) => ts.isOptionalChain(n) && !(n.parent && ts.isOptionalChain(n.parent) && n.parent.expression === n)
  function flattenChain(n) {
    const links = []
    let cur = n
    while (ts.isOptionalChain(cur) || (ts.isPropertyAccessExpression(cur) && cur.questionDotToken)) {
      if (!ts.isPropertyAccessExpression(cur)) return null
      links.unshift(cur)
      if (cur.questionDotToken && !ts.isOptionalChain(cur.expression)) {
        cur = cur.expression
        break
      }
      cur = cur.expression
    }
    if (!isSimple(cur)) return null
    return { base: cur, links }
  }
  function chainParts(n, visit) {
    const fl = flattenChain(n)
    if (!fl) return null
    const guards = []
    let v = visit(fl.base)
    for (const l of fl.links) {
      if (l.questionDotToken) {
        guards.push(f.createBinaryExpression(v, ts.SyntaxKind.ExclamationEqualsToken, f.createNull()))
        v = f.createNonNullExpression(v)
      }
      v = f.createPropertyAccessExpression(v, l.name.text)
    }
    return { guards, v, t: typeAt(n), node: n }
  }
  const and = (xs) => xs.reduce((a, b) => f.createBinaryExpression(a, ts.SyntaxKind.AmpersandAmpersandToken, b))
  function present(p) {
    // "value is there and truthy-safe" checks per type
    const parts = p.t.isUnion() ? p.t.types.filter((x) => !nullish(x)) : [p.t]
    if (parts.every((x) => x.flags & T.NumberLike)) return { cond: isOptNum(p.node) ? f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, isNaNCall(p.v)) : null, v: p.v, absent: f.createIdentifier('NaN'), truthy: and([f.createBinaryExpression(p.v, ts.SyntaxKind.ExclamationEqualsToken, f.createNumericLiteral(0)), f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, isNaNCall(p.v))]) }
    if (parts.every((x) => x.flags & T.BooleanLike)) return { cond: null, v: p.v, absent: f.createFalse(), truthy: p.v }
    const nullable = p.t.isUnion() && p.t.types.some(nullish)
    return {
      cond: nullable ? f.createBinaryExpression(p.v, ts.SyntaxKind.ExclamationEqualsToken, f.createNull()) : null,
      v: nullable ? f.createNonNullExpression(p.v) : p.v,
      absent: f.createNull(),
      truthy: f.createBinaryExpression(p.v, ts.SyntaxKind.ExclamationEqualsToken, f.createNull()),
    }
  }
  function lowerChain(n, visit) {
    const p = chainParts(n, visit)
    if (!p) {
      report(n, 'optional-chain', 'error', '`?.` on a call / index / computed base: check for null first (`if (x != null)`)')
      return null
    }
    report(n, 'optional-chain', 'rewrite', '`?.` -> explicit null checks')
    const pr = present(p)
    const par = n.parent
    const boolCtx =
      (ts.isPrefixUnaryExpression(par) && par.operator === ts.SyntaxKind.ExclamationToken) ||
      ((ts.isIfStatement(par) || ts.isWhileStatement(par) || ts.isConditionalExpression(par)) && (par.expression === n || par.condition === n)) ||
      (ts.isBinaryExpression(par) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(par.operatorToken.kind))
    if (boolCtx) return f.createParenthesizedExpression(and([...p.guards, pr.truthy]))
    return f.createParenthesizedExpression(f.createConditionalExpression(and(p.guards), undefined, pr.v, undefined, pr.absent))
  }

  // ---- main visitor ---------------------------------------------------------------------------
  const prologue = []
  const result = ts.transform(sf, [
    (ctx) => {
      const visit = (node) => {
        // imports
        if (ts.isImportDeclaration(node)) {
          const spec = node.moduleSpecifier.text
          const mapped = spec === '@dcl/sdk/math' ? MATH_AS : spec === '@dcl/sdk/movement' ? MOVEMENT_AS : spec.startsWith('.') ? spec : null
          if (!mapped) {
            report(node, 'import', 'error', `'${spec}' is not available inside the movement cell (only @dcl/sdk/math, @dcl/sdk/movement and your own files)`)
            return node
          }
          const cl = node.importClause
          const named = cl?.namedBindings && ts.isNamedImports(cl.namedBindings)
            ? f.createNamedImports(cl.namedBindings.elements.map((e) => f.createImportSpecifier(false, e.propertyName, e.name)))
            : cl?.namedBindings
          return f.createImportDeclaration(node.modifiers, cl && f.createImportClause(false, cl.name, named), f.createStringLiteral(mapped))
        }
        if (ts.isInterfaceDeclaration(node)) {
          if (node.members.some((m) => !ts.isPropertySignature(m))) report(node, 'interface-methods', 'error', 'interfaces with methods: use a class')
          if (node.heritageClauses?.length) report(node, 'interface-extends', 'error', 'interface inheritance is not supported yet')
          const t = checker.getTypeAtLocation(node)
          report(node, 'interface-to-class', 'rewrite', `interface ${node.name.text} -> class`)
          const exp = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
          return classDecl(node.name.text, fieldsOf(t, node), exp, null)
        }
        if (ts.isTypeAliasDeclaration(node)) {
          const t = checker.getTypeAtLocation(node.name)
          const exp = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
          if (t.isUnion() && t.types.every((x) => x.flags & T.StringLiteral)) {
            report(node, 'string-union', 'rewrite', `${node.name.text}: string literal union -> string`)
            return f.createTypeAliasDeclaration(node.modifiers, node.name, undefined, ref('string'))
          }
          if (t.flags & T.Object && ts.isTypeLiteralNode(node.type)) {
            report(node, 'interface-to-class', 'rewrite', `type ${node.name.text} -> class`)
            return classDecl(node.name.text, fieldsOf(t, node), exp, null)
          }
          return f.createTypeAliasDeclaration(node.modifiers, node.name, undefined, mapType(t, node, node.name.text))
        }
        // explicit type annotations anywhere -> AS types
        if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) {
          const hint = node.parent && (ts.isFunctionLike(node.parent) && node.parent.name ? 'Ret_' + node.parent.name.getText(sf) : node.parent.name?.getText?.(sf) ?? 'Obj')
          return mapType(checker.getTypeFromTypeNode(node), node, hint || 'Obj')
        }
        if (ts.isPropertyDeclaration(node) && ts.isClassDeclaration(node.parent) && !node.type) {
          report(node, 'number-to-f64', 'rewrite', `field ${node.name.getText(sf)}: inferred type annotated`)
          return f.createPropertyDeclaration(node.modifiers, node.name, node.questionToken ?? node.exclamationToken, mapType(typeAt(node.name), node), node.initializer && visit(node.initializer))
        }
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
          const init = node.initializer
          if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) return ts.visitEachChild(node, visit, ctx)
          let type = node.type ? visit(node.type) : null
          if (!type) {
            const t = typeAt(node.name)
            // integer loop counters stay i32 (array indices); every other number is f64
            const isCounter = node.parent?.parent && ts.isForStatement(node.parent.parent) && init && ts.isNumericLiteral(init) && /^\d+$/.test(init.text)
            type = isCounter ? ref('i32') : mapType(t, node, node.name.text[0].toUpperCase() + node.name.text.slice(1))
            if (!isCounter && t.flags & T.NumberLike) report(node, 'number-to-f64', 'rewrite', `${node.name.text}: inferred number annotated as f64`)
          }
          let initV = init && visit(init)
          if (!init && isOptNum(node.name)) initV = f.createIdentifier('NaN')
          return f.createVariableDeclaration(node.name, undefined, type, initV)
        }
        if ((ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) && node.body) {
          if (enclosingFn(node) && !ts.isMethodDeclaration(node)) {
            const caps = captures(node)
            if (caps.length) report(node, 'closure-captures', 'error', `callback captures local ${caps.map((c) => `'${c}'`).join(', ')}; compiled cells cannot capture locals: use a for loop or pass them as arguments`)
          }
          const sig = checker.getSignatureFromDeclaration(node)
          const name = node.name?.getText?.(sf) ?? (ts.isVariableDeclaration(node.parent) ? node.parent.name.getText(sf) : 'fn')
          const ret = node.type ? visit(node.type) : mapType(checker.getReturnTypeOfSignature(sig), node, 'Ret_' + name)
          if (!node.type) report(node, 'return-type', 'rewrite', `${name}: return type annotated`)
          const params = node.parameters.map((p) => {
            if (p.questionToken) report(p, 'optional-param', 'error', 'optional parameters: give a default value instead')
            const pt = p.type ? visit(p.type) : mapType(typeAt(p.name), p)
            return f.createParameterDeclaration(p.modifiers, p.dotDotDotToken, p.name, undefined, pt, p.initializer && visit(p.initializer))
          })
          const body = ts.isBlock(node.body) ? f.createBlock(node.body.statements.flatMap((s) => lowerStatement(s, visit)), true) : visit(node.body)
          if (ts.isFunctionDeclaration(node)) return f.createFunctionDeclaration(node.modifiers, node.asteriskToken, node.name, undefined, params, ret, body)
          if (ts.isMethodDeclaration(node)) return f.createMethodDeclaration(node.modifiers, node.asteriskToken, node.name, undefined, undefined, params, ret, body)
          if (ts.isArrowFunction(node)) return f.createArrowFunction(node.modifiers, undefined, params, ret, node.equalsGreaterThanToken, body)
          return f.createFunctionExpression(node.modifiers, node.asteriskToken, node.name, undefined, params, ret, body)
        }
        if (ts.isBlock(node)) return f.createBlock(node.statements.flatMap((s) => lowerStatement(s, visit)), true)
        if (ts.isCaseClause(node)) return f.createCaseClause(visit(node.expression), node.statements.flatMap((s) => lowerStatement(s, visit)))
        if (ts.isDefaultClause(node)) return f.createDefaultClause(node.statements.flatMap((s) => lowerStatement(s, visit)))
        // `x as const`
        if (ts.isAsExpression(node) && ts.isTypeReferenceNode(node.type) && node.type.typeName.getText(sf) === 'const') {
          report(node, 'as-const', 'rewrite', '`as const` dropped (constants become class fields)')
          return visit(node.expression)
        }
        if (ts.isObjectLiteralExpression(node)) {
          const props = []
          const explicit = new Set(node.properties.filter((p) => !ts.isSpreadAssignment(p)).map((p) => p.name?.getText(sf)))
          for (const p of node.properties) {
            if (ts.isSpreadAssignment(p)) {
              if (!isSimple(p.expression)) {
                report(p, 'spread-complex', 'error', 'spread of a computed value: assign it to a const first')
                continue
              }
              report(p, 'spread', 'rewrite', 'object spread expanded field by field')
              for (const name of propNames(typeAt(p.expression)))
                if (!explicit.has(name)) props.push(f.createPropertyAssignment(name, f.createPropertyAccessExpression(visit(p.expression), name)))
            } else if (ts.isShorthandPropertyAssignment(p)) props.push(f.createPropertyAssignment(p.name.text, visit(p.name)))
            else if (ts.isPropertyAssignment(p)) props.push(f.createPropertyAssignment(p.name, visit(p.initializer)))
            else report(p, 'object-methods', 'error', 'methods/getters in object literals are not supported')
          }
          // make sure AS knows the class: the contextual type must map to a class
          const ctxT = checker.getContextualType(node)
          if (!ctxT) {
            const tn = mapType(typeAt(node), node)
            return f.createAsExpression(f.createObjectLiteralExpression(props, true), tn)
          }
          return f.createObjectLiteralExpression(props, true)
        }
        if (ts.isElementAccessExpression(node)) {
          const ot = typeAt(node.expression)
          if (!checker.isArrayType(ot) && !(ot.getSymbol()?.name ?? '').includes('Array') && !(ot.flags & T.StringLike)) {
            const arg = node.argumentExpression
            if (ts.isStringLiteral(arg)) return f.createPropertyAccessExpression(visit(node.expression), arg.text)
            const cls = mapType(ot, node)
            const entry = synthByName.get(cls.typeName?.text)
            const vt = checker.getPropertiesOfType(ot).map((p) => checker.getTypeOfSymbolAtLocation(p, node))
            if (entry && vt.every((x) => checker.typeToString(x) === checker.typeToString(vt[0]))) {
              entry.needGet = mapType(vt[0], node)
              report(node, 'record-index', 'rewrite', 'record indexed by a string key -> generated get()')
              if (ts.isBinaryExpression(node.parent) && node.parent.left === node && node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken)
                report(node, 'record-write', 'error', 'writing a record by computed key is not supported')
              return f.createCallExpression(f.createPropertyAccessExpression(visit(node.expression), 'get'), undefined, [visit(arg)])
            }
            report(node, 'dynamic-key', 'error', 'object indexed by a computed key: use a switch or a Map')
          }
        }
        if (ts.isBinaryExpression(node)) {
          const k = node.operatorToken.kind
          const eqs = [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]
          if (eqs.includes(k)) {
            const [a, b] = isUndef(node.right) ? [node.left, node.right] : [node.right, node.left]
            if (isUndef(b) && ts.isOptionalChain(a) && chainTop(a)) {
              const p = chainParts(a, visit)
              if (p) {
                report(node, 'optional-chain', 'rewrite', '`a?.b === undefined` -> explicit null checks')
                const pr = present(p)
                const has = and([...p.guards, ...(pr.cond ? [pr.cond] : [])])
                const isEq = k === ts.SyntaxKind.EqualsEqualsEqualsToken || k === ts.SyntaxKind.EqualsEqualsToken
                return f.createParenthesizedExpression(isEq ? f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, f.createParenthesizedExpression(has)) : has)
              }
            }
            if (isUndef(b) && isOptNum(a)) {
              report(node, 'optional-number', 'rewrite', 'optional number: undefined check -> isNaN')
              const c = isNaNCall(visit(a))
              return k === ts.SyntaxKind.EqualsEqualsEqualsToken || k === ts.SyntaxKind.EqualsEqualsToken ? c : f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, c)
            }
            if (isUndef(b) && ts.isIdentifier(b) && b.text === 'undefined')
              return f.createBinaryExpression(visit(a), k === ts.SyntaxKind.EqualsEqualsEqualsToken || k === ts.SyntaxKind.EqualsEqualsToken ? ts.SyntaxKind.EqualsEqualsToken : ts.SyntaxKind.ExclamationEqualsToken, f.createNull())
          }
          if (k === ts.SyntaxKind.EqualsToken && isUndef(node.right) && isOptNum(node.left)) {
            report(node, 'optional-number', 'rewrite', 'optional number: = undefined -> NaN')
            return f.createAssignment(visit(node.left), f.createIdentifier('NaN'))
          }
          if (k === ts.SyntaxKind.QuestionQuestionToken) {
            const L = node.left
            if (ts.isOptionalChain(L) && chainTop(L)) {
              const p = chainParts(L, visit)
              if (p) {
                report(node, 'optional-chain', 'rewrite', '`a?.b ?? d` -> explicit null checks')
                const pr = present(p)
                return f.createParenthesizedExpression(f.createConditionalExpression(and([...p.guards, ...(pr.cond ? [pr.cond] : [])]), undefined, pr.v, undefined, visit(node.right)))
              }
            }
            if (isOptNum(L)) {
              report(node, 'optional-number', 'rewrite', 'optional number: ?? -> isNaN')
              return f.createParenthesizedExpression(f.createConditionalExpression(isNaNCall(visit(L)), undefined, visit(node.right), undefined, visit(L)))
            }
            if (!isSimple(L)) {
              report(node, 'nullish-complex', 'error', '`??` on a computed value: assign it to a const first')
              return node
            }
            report(node, 'nullish', 'rewrite', '?? -> explicit null check')
            return f.createParenthesizedExpression(
              f.createConditionalExpression(f.createBinaryExpression(visit(L), ts.SyntaxKind.ExclamationEqualsToken, f.createNull()), undefined, f.createNonNullExpression(visit(L)), undefined, visit(node.right)),
            )
          }
          if (k === ts.SyntaxKind.PlusToken && (typeAt(node.left).flags & T.StringLike) !== (typeAt(node.right).flags & T.StringLike))
            report(node, 'string-concat-number', 'error', 'string + number: use a template literal')
        }
        if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isCallExpression(node)) && ts.isOptionalChain(node) && chainTop(node)) {
          const r = lowerChain(node, visit)
          if (r) return r
        }
        if (ts.isIdentifier(node) && node.text === 'undefined' && !ts.isPropertyAccessExpression(node.parent)) return f.createNull()
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'Math') {
          const m = node.expression.name.text
          if ((m === 'min' || m === 'max') && node.arguments.length > 2) {
            report(node, 'math-variadic', 'rewrite', `Math.${m} with ${node.arguments.length} args nested`)
            const args = node.arguments.map((a) => visit(a))
            return args.slice(1).reduce((acc, a) => f.createCallExpression(f.createPropertyAccessExpression(f.createIdentifier('Math'), m), undefined, [acc, a]), args[0])
          }
          if (m === 'random') report(node, 'nondeterminism', 'error', 'Math.random() is not deterministic across clients; derive randomness from inputs')
        }
        if (ts.isTypeOfExpression(node)) report(node, 'typeof', 'error', '`typeof` checks: types are fixed at compile time; use a tag field')
        if (ts.isDeleteExpression(node)) report(node, 'delete', 'error', '`delete` is not supported; set a default')
        if (ts.isClassDeclaration(node) && node.heritageClauses) report(node, 'class-extends', 'warn', 'class inheritance compiles but is not covered by the conversion tests')
        if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && ['Map', 'Set', 'Date', 'Promise', 'RegExp'].includes(node.expression.text))
          report(node, 'builtin', node.expression.text === 'Map' || node.expression.text === 'Set' ? 'warn' : 'error', `${node.expression.text} inside a movement cell`)
        if (node.kind === ts.SyntaxKind.AwaitExpression || node.kind === ts.SyntaxKind.YieldExpression) report(node, 'async', 'error', 'async/generators cannot run inside a synchronous tick')
        if (ts.isRegularExpressionLiteral(node)) report(node, 'regex', 'error', 'regular expressions are not available')
        // narrowed nullable references: AS does not narrow fields, add `!`
        if (ts.isPropertyAccessExpression(node) && !ts.isNonNullExpression(node.parent) && !(ts.isBinaryExpression(node.parent) && node.parent.left === node) && nullableDeclared(node)) {
          const t = typeAt(node)
          if (!(t.isUnion() && t.types.some(nullish)) && !nullish(t)) return f.createNonNullExpression(ts.visitEachChild(node, visit, ctx))
        }
        return ts.visitEachChild(node, visit, ctx)
      }
      return (root) => {
        const stmts = root.statements.flatMap((s) => lowerStatement(s, visit))
        return f.updateSourceFile(root, stmts)
      }
    },
  ])
  // ECS / engine API use is out of the movement-cell contract (inputs arrive as arguments)
  const ECS = new Set(['engine', 'Transform', 'inputSystem', 'raycastSystem', 'pointerEventsSystem', 'executeTask', 'movePlayerTo', 'AvatarMovement', 'PlayerIdentityData', 'AvatarShape', 'GltfContainer', 'MeshCollider', 'UiCanvasInformation', 'EngineInfo', 'Raycast', 'RaycastResult', 'triggerAreaEventsSystem', 'PhysicsCombinedImpulse', 'AvatarMovementInfo', 'InputModifier', 'AvatarLocomotionSettings'])
  const seen = new Set()
  const scan = (n) => {
    if (ts.isIdentifier(n) && ECS.has(n.text) && !ts.isImportSpecifier(n.parent)) {
      const k = n.text + ':' + sf.getLineAndCharacterOfPosition(n.getStart(sf)).line
      if (!seen.has(k)) {
        seen.add(k)
        report(n, 'ecs-api', 'error', `'${n.text}' (ECS / engine state) is not reachable from the movement cell; read it from the step arguments`)
      }
    }
    ts.forEachChild(n, scan)
  }
  scan(sf)
  if (lintOnly) return ''
  const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed })
  const outSf = result.transformed[0]
  // emit synthesized classes after the imports
  const classes = [...synth.values()].map((e) => printer.printNode(ts.EmitHint.Unspecified, classDecl(e.name, e.fields, true, e.needGet), outSf))
  let text = printer.printFile(outSf)
  const lines = text.split('\n')
  let lastImport = -1
  lines.forEach((l, i) => {
    if (/^import /.test(l)) lastImport = i
  })
  const imported = new Set([...text.matchAll(/import \{([^}]*)\}/g)].flatMap((m) => m[1].split(',').map((x) => x.trim().split(' as ').pop())))
  const extra = []
  const missSdk = [...usedSdk].filter((n) => !imported.has(n))
  const missMath = [...usedMath].filter((n) => !imported.has(n))
  if (missSdk.length) extra.push(`import { ${missSdk.join(', ')} } from "${MOVEMENT_AS}";`)
  if (missMath.length) extra.push(`import { ${missMath.join(', ')} } from "${MATH_AS}";`)
  lines.splice(lastImport + 1, 0, ...extra, '', ...classes)
  return lines.join('\n') + '\n'
}

// ---- CLI ----------------------------------------------------------------------------------------
if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const a = process.argv.slice(2)
  const lintOnly = a.includes('--lint-only')
  const json = a.includes('--json')
  const ti = a.indexOf('--tsconfig')
  const pos = a.filter((x, i) => !x.startsWith('--') && !(ti >= 0 && i === ti + 1))
  const entry = path.resolve(pos[0])
  const outDir = pos[1] && path.resolve(pos[1])
  const tsconfig = ti >= 0 ? path.resolve(a[ti + 1]) : path.join(path.dirname(entry), 'tsconfig.json')
  const t0 = performance.now()
  const files = lintOnly && fs.statSync(entry).isDirectory() ? fs.readdirSync(entry).filter((x) => x.endsWith('.ts')).map((x) => path.join(entry, x)) : undefined
  const { files: out, diags } = convert({ entry, tsconfig, lintOnly, files })
  const ms = performance.now() - t0
  if (!lintOnly) {
    fs.mkdirSync(outDir, { recursive: true })
    const asMath = path.relative(outDir, path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../as-sdk/math')).replace(/\\/g, '/')
    const asMove = asMath.replace(/math$/, 'movement')
    for (const o of out) fs.writeFileSync(path.join(outDir, path.basename(o.path)), o.text.replaceAll(MATH_AS, asMath).replaceAll(MOVEMENT_AS, asMove))
  }
  if (json) console.log(JSON.stringify({ ms, diags }, null, 1))
  else {
    for (const d of diags.filter((d) => d.kind !== 'rewrite')) console.log(`${d.file}:${d.line}:${d.col} ${d.kind} [${d.rule}] ${d.message}`)
    const by = {}
    for (const d of diags) by[d.kind + ' ' + d.rule] = (by[d.kind + ' ' + d.rule] || 0) + 1
    console.log('summary', JSON.stringify(by), `(${ms.toFixed(0)} ms)`)
  }
}
