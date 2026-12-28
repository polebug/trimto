#!/usr/bin/env python3
"""Zero-dependency Python stdlib AST scanner for TrimTo.

Reads a JSON array of `{absPath, relPath}` from stdin and emits JSON:
`{"callsites": [...], "unboundedToolHandlers": [...]}`.
"""
import ast
import json
import re
import sys

VOLATILE_RE = re.compile(
    r"(datetime\.now|datetime\.utcnow|date\.today|time\.time|uuid4|random\.|os\.environ|\{(?:now|today|timestamp|current_date|request_id|session_id|user_id|tenant_id|org_id)\})",
    re.I,
)


def const_str(node, env):
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.Name) and node.id in env:
        return const_str(env[node.id], {})
    if isinstance(node, ast.JoinedStr):
        return "".join(
            v.value if isinstance(v, ast.Constant) and isinstance(v.value, str) else "{expr}"
            for v in node.values
        )
    return None


def const_num(node, env):
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)):
        return node.value
    if isinstance(node, ast.Name) and node.id in env:
        return const_num(env[node.id], {})
    return None


def full_attr(node):
    parts = []
    cur = node
    while isinstance(cur, ast.Attribute):
        parts.append(cur.attr)
        cur = cur.value
    if isinstance(cur, ast.Name):
        parts.append(cur.id)
    parts.reverse()
    return ".".join(parts)


DIRECT_LLM_HTTP_RE = re.compile(
    r"https?://(?:api\.anthropic\.com/v1/messages|api\.openai\.com/v1/(?:chat/completions|responses)|generativelanguage\.googleapis\.com/v1(?:beta)?/models/|openrouter\.ai/api/v1/(?:chat/completions|responses))",
    re.I,
)
CLI_META_ARG_RE = re.compile(r"^(?:mcp|--version|-v|--help|-h|login|logout|doctor)$", re.I)


def detect_sdk(call_name, imports, node=None, env=None):
    if call_name.endswith("chat.completions.create") or call_name.endswith("responses.create") or call_name.endswith("completions.parse"):
        return ("openai", call_name.split(".")[-2] + "." + call_name.split(".")[-1])
    if call_name.endswith("messages.create") or call_name.endswith("messages.stream"):
        return ("anthropic", call_name.split(".")[-2] + "." + call_name.split(".")[-1])
    if call_name.endswith("generate_content") or call_name.endswith("generate_content_async") or call_name.endswith("generate_content_stream"):
        if any("google" in m or "vertexai" in m or "genai" in m for m in imports):
            return ("google-genai", call_name.split(".")[-1])
    if call_name in ("litellm.completion", "litellm.acompletion", "completion", "acompletion"):
        if any("litellm" in m for m in imports):
            return ("litellm", call_name.split(".")[-1])
    if call_name in ("Agent", "pydantic_ai.Agent") and any("pydantic_ai" in m for m in imports):
        return ("pydantic-ai", "Agent")
    if call_name in ("ChatOpenAI", "ChatAnthropic", "create_react_agent") and any("langchain" in m or "langgraph" in m for m in imports):
        return ("langchain", call_name)
    if node is not None and env is not None:
        if call_name.endswith(".post") or call_name in ("requests.post", "httpx.post"):
            url = const_str(node.args[0], env) if node.args else None
            if url and DIRECT_LLM_HTTP_RE.search(url):
                return ("direct-http", "http.post")
        if call_name in ("subprocess.run", "subprocess.Popen", "subprocess.check_output", "run", "Popen"):
            if node.args and isinstance(node.args[0], (ast.List, ast.Tuple)) and node.args[0].elts:
                cmd = const_str(node.args[0].elts[0], env)
                arg1 = const_str(node.args[0].elts[1], env) if len(node.args[0].elts) > 1 else None
                if cmd in ("claude", "codex") and not (arg1 and CLI_META_ARG_RE.match(arg1)):
                    return ("cli-agent", f"{cmd}-cli")
    return None


def scan_file(abs_path, rel_path):
    try:
        with open(abs_path, "r", encoding="utf-8", errors="ignore") as f:
            source = f.read()
    except OSError:
        return [], []

    if not re.search(
        r"completions\.create|responses\.create|messages\.create|messages\.stream|generate_content|litellm|ChatOpenAI|ChatAnthropic|create_react_agent|pydantic_ai|api\.anthropic\.com/v1/messages|api\.openai\.com/v1/(?:chat/completions|responses)|generativelanguage\.googleapis\.com|openrouter\.ai/api/v1|subprocess\.(?:run|Popen|check_output)",
        source,
    ):
        return [], []

    try:
        tree = ast.parse(source, filename=rel_path)
    except SyntaxError:
        return [], []

    imports = set()
    const_env = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imports.add(alias.name)
        elif isinstance(node, ast.ImportFrom) and node.module:
            imports.add(node.module)
        elif isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            const_env.setdefault(node.targets[0].id, node.value)

    lines = source.splitlines()
    callsites = []
    unbounded = []

    def get_source_seg(n):
        seg = ast.get_source_segment(source, n)
        return seg if seg else ""

    def walk(node, ancestors):
        if isinstance(node, ast.Call):
            cname = full_attr(node.func)
            det = detect_sdk(cname, imports, node, const_env)
            if det:
                sdk, op = det
                kw = {k.arg: k.value for k in node.keywords if k.arg}
                call_src = get_source_seg(node)

                model_id = const_str(kw.get("model"), const_env) or const_str(kw.get("model_name"), const_env)
                if not model_id and sdk == "pydantic-ai" and node.args:
                    model_id = const_str(node.args[0], const_env)

                max_tok = const_num(kw.get("max_tokens") or kw.get("max_output_tokens") or kw.get("max_completion_tokens"), const_env)
                max_retries = const_num(kw.get("max_retries"), const_env)
                max_steps = const_num(kw.get("max_steps") or kw.get("recursion_limit"), const_env)
                reasoning_effort = const_str(kw.get("reasoning_effort"), const_env)
                thinking_budget = None
                if "thinking" in kw:
                    m_tb = re.search(r"budget_tokens['\"]?\s*[:=]\s*(\d+)", get_source_seg(kw["thinking"]))
                    if m_tb:
                        thinking_budget = int(m_tb.group(1))

                has_cache = bool(re.search(r"cache_control|cached_content|prompt_cache", call_src, re.I))
                cache_ttl = "1h" if (has_cache and re.search(r"1h", call_src)) else ("5m" if has_cache else None)

                # Tools count
                bound_tool_count = 0
                bound_tool_names = []
                if "tools" in kw:
                    tv = kw["tools"]
                    if isinstance(tv, (ast.List, ast.Tuple)):
                        bound_tool_count = len(tv.elts)
                        for e in tv.elts[:25]:
                            if isinstance(e, ast.Name):
                                bound_tool_names.append(e.id)
                    else:
                        bound_tool_count = 1

                # System prompt raw text extraction
                prompt_raw = None
                sys_node = kw.get("system") or kw.get("system_prompt") or kw.get("instructions")
                if sys_node is not None:
                    prompt_raw = get_source_seg(sys_node)
                    lit = const_str(sys_node, const_env)
                    if lit and len(lit) > len(prompt_raw):
                        prompt_raw = lit
                elif "messages" in kw and isinstance(kw["messages"], ast.List) and kw["messages"].elts:
                    first_msg = get_source_seg(kw["messages"].elts[0])
                    if "system" in first_msg:
                        prompt_raw = first_msg

                # Loop classification
                inside_loop = False
                loop_kind = None
                for anc in reversed(ancestors):
                    if isinstance(anc, (ast.For, ast.AsyncFor, ast.While)):
                        inside_loop = True
                        hdr = lines[anc.lineno - 1] if 0 < anc.lineno <= len(lines) else ""
                        if re.search(r"\b(attempt|retry|retries|tries)\b", hdr, re.I):
                            loop_kind = "retry_loop"
                        elif re.search(r"\b(batch|batches|chunk|chunks)\b", hdr, re.I):
                            loop_kind = "batched_loop"
                        elif isinstance(anc, ast.While):
                            loop_kind = "while_loop"
                        else:
                            loop_kind = "item_loop"
                        break

                enclosing_fn = None
                enclosing_src = ""
                for anc in reversed(ancestors):
                    if isinstance(anc, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        enclosing_fn = anc.name
                        enclosing_src = get_source_seg(anc)
                        break

                has_sliding = bool(re.search(r"(messages|history)\s*\[\s*-\d+\s*:\s*\]", enclosing_src))
                has_telemetry = bool(
                    re.search(r"langfuse|posthog|helicone|otel|trace|metadata|function_id|name\s*=", call_src, re.I)
                    or any("langfuse" in m or "posthog" in m or "opentelemetry" in m or "traceloop" in m for m in imports)
                )
                fn_id = const_str(kw.get("name"), const_env)
                has_struct = bool(
                    op.endswith("parse")
                    or "response_format" in kw
                    or "result_type" in kw
                    or "output_type" in kw
                )

                callsites.append(
                    {
                        "id": f"{rel_path}:{node.lineno}",
                        "file": rel_path,
                        "line": node.lineno,
                        "language": "py",
                        "sdk": sdk,
                        "operation": op,
                        "enclosingFunction": enclosing_fn,
                        "modelId": model_id,
                        "modelRawExpr": get_source_seg(kw["model"])[:120] if "model" in kw else None,
                        "functionId": fn_id,
                        "hasTelemetry": has_telemetry,
                        "telemetryStripsMetadata": False,
                        "hasCacheControl": has_cache,
                        "cacheTtl": cache_ttl,
                        "reasoningEffort": reasoning_effort,
                        "thinkingBudgetTokens": thinking_budget,
                        "maxTokens": int(max_tok) if max_tok is not None else None,
                        "hasMaxTokens": max_tok is not None,
                        "maxSteps": int(max_steps) if max_steps is not None else None,
                        "hasStepCap": max_steps is not None,
                        "maxRetries": int(max_retries) if max_retries is not None else None,
                        "insideLoop": inside_loop,
                        "loopKind": loop_kind,
                        "boundToolCount": bound_tool_count,
                        "boundToolNames": bound_tool_names,
                        "usesDeferredTools": bool(re.search(r"defer_loading|tool_search", call_src, re.I)),
                        "usesCodeMode": False,
                        "hasUnboundedToolPayload": bool(re.search(r"json\.dumps\(", call_src) and not re.search(r"\[:\d+\]", call_src)),
                        "hasSlidingHistorySlice": has_sliding,
                        "hasStructuredOutput": has_struct,
                        "promptRaw": prompt_raw,
                        "rawSnippet": re.sub(r"\s+", " ", call_src)[:260],
                    }
                )

        ancestors.append(node)
        for child in ast.iter_child_nodes(node):
            walk(child, ancestors)
        ancestors.pop()

    walk(tree, [])
    return callsites, unbounded


def main():
    files = json.load(sys.stdin)
    all_calls = []
    all_unbounded = []
    for item in files:
        cs, ub = scan_file(item["absPath"], item["relPath"])
        all_calls.extend(cs)
        all_unbounded.extend(ub)
    json.dump({"callsites": all_calls, "unboundedToolHandlers": all_unbounded}, sys.stdout)


if __name__ == "__main__":
    main()
