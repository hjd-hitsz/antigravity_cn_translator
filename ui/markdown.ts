function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function isSafeHttpUrl(raw: string): string | null {
	const trimmed = raw.trim();
	if (/^https?:\/\/[^\s<>"]+$/i.test(trimmed)) {
		return trimmed;
	}
	return null;
}

function renderInlineMarkdown(raw: string): string {
	const tokens: string[] = [];
	const hold = (html: string): string => {
		const idx = tokens.push(html) - 1;
		return `\u0000MD${idx}\u0000`;
	};
	const expandTokens = (text: string): string =>
		text.replace(/\u0000MD(\d+)\u0000/g, (_, idx: string) => tokens[Number(idx)] ?? "");

	// Protect inline code spans first so inner markdown tokens stay literal.
	let working = raw.replace(/``([^`\n]+(?:`[^`\n]+)*)``/g, (_, code: string) =>
		hold(`<code>${escapeHtml(code.trim())}</code>`),
	);
	working = working.replace(/`([^`\n]+)`/g, (_, code: string) => hold(`<code>${escapeHtml(code)}</code>`));

	// Convert safe [label](url) links before escaping remaining text.
	working = working.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (full, label: string, url: string) => {
		const safeUrl = isSafeHttpUrl(url);
		if (!safeUrl) return full;
		return hold(
			`<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${expandTokens(escapeHtml(label))}</a>`,
		);
	});

	let escaped = escapeHtml(working);
	escaped = escaped.replace(/\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*/g, (_, bold: string) => `<strong>${bold}</strong>`);
	escaped = escaped.replace(
		/(^|[^*])\*([^\s*](?:[^*\n]*?[^\s*])?)\*/g,
		(_, pre: string, italic: string) => `${pre}<em>${italic}</em>`,
	);
	escaped = escaped.replace(/~~([^\s~](?:[^~\n]*?[^\s~])?)~~/g, (_, strike: string) => `<del>${strike}</del>`);

	return expandTokens(escaped);
}

function stripLeadingIndent(line: string, maxCols: number): string {
	if (maxCols <= 0) return line;
	let cols = 0;
	let idx = 0;
	while (idx < line.length && cols < maxCols) {
		const ch = line[idx];
		if (ch === " ") {
			cols += 1;
			idx += 1;
		} else if (ch === "\t") {
			cols += Math.min(4, maxCols - cols);
			idx += 1;
		} else {
			break;
		}
	}
	return line.slice(idx);
}

function splitPipeRow(line: string): string[] {
	const stripped = line.trim().replace(/^\|/, "").replace(/\|$/, "");
	return stripped.split("|").map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
	if (!line.includes("|")) return false;
	const cells = splitPipeRow(line);
	return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

export type MarkdownBlockKind = "paragraph" | "heading" | "code" | "blockquote" | "list" | "table" | "hr";

export interface MarkdownBlock {
	kind: MarkdownBlockKind;
	raw: string;
	html: string;
	listTag?: "ul" | "ol";
	olStart?: number;
	listItems?: string[];
}

export function parseMarkdownBlocks(md: string): MarkdownBlock[] {
	const source = String(md ?? "").replace(/\0/g, "").replace(/\r\n/g, "\n").trim();
	if (!source) return [];

	const lines = source.split("\n");
	const blocks: MarkdownBlock[] = [];

	let codeFence: { char: string; len: number; indent: number } | null = null;
	let codeRawLines: string[] = [];
	let codeLines: string[] = [];
	let paraLines: string[] = [];
	let quoteRawLines: string[] = [];
	let quoteLines: string[] = [];
	let listTag: "ul" | "ol" | null = null;
	let olStart = 1;
	let listRawLines: string[] = [];
	let listItems: string[] = [];

	const flushPara = () => {
		if (paraLines.length > 0) {
			blocks.push({
				kind: "paragraph",
				raw: paraLines.join("\n").trim(),
				html: `<p>${paraLines.map((line) => renderInlineMarkdown(line)).join("<br />")}</p>`,
			});
			paraLines = [];
		}
	};

	const flushQuote = () => {
		if (quoteLines.length > 0) {
			blocks.push({
				kind: "blockquote",
				raw: quoteRawLines.join("\n").trim(),
				html: `<blockquote>${quoteLines.map((line) => renderInlineMarkdown(line)).join("<br />")}</blockquote>`,
			});
			quoteRawLines = [];
			quoteLines = [];
		}
	};

	const flushList = () => {
		if (listTag && listItems.length > 0) {
			const openTag = listTag === "ol" && olStart !== 1 ? `<ol start="${olStart}">` : `<${listTag}>`;
			blocks.push({
				kind: "list",
				raw: listRawLines.join("\n").trim(),
				html: `${openTag}${listItems.map((item) => `<li>${renderInlineMarkdown(item)}</li>`).join("")}</${listTag}>`,
				listTag,
				olStart,
				listItems: [...listItems],
			});
		}
		listTag = null;
		olStart = 1;
		listRawLines = [];
		listItems = [];
	};

	const flushAllText = () => {
		flushPara();
		flushQuote();
		flushList();
	};

	for (let i = 0; i < lines.length; i++) {
		const rawLine = lines[i];
		const trimmed = rawLine.trim();

		if (codeFence !== null) {
			codeRawLines.push(rawLine);
			const closeMatch = trimmed.match(/^(`{3,}|~{3,})$/);
			if (closeMatch && closeMatch[1][0] === codeFence.char && closeMatch[1].length >= codeFence.len) {
				const indent = codeFence.indent;
				blocks.push({
					kind: "code",
					raw: codeRawLines.join("\n").trim(),
					html: `<pre class="md-pre"><code>${escapeHtml(codeLines.map((l) => stripLeadingIndent(l, indent)).join("\n"))}</code></pre>`,
				});
				codeFence = null;
				codeRawLines = [];
				codeLines = [];
			} else {
				codeLines.push(rawLine);
			}
			continue;
		}

		const openFence = rawLine.match(/^([ \t]*)(`{3,}|~{3,})(.*)$/);
		if (openFence && (openFence[2][0] !== "`" || !openFence[3].includes("`"))) {
			flushAllText();
			let indent = 0;
			for (const ch of openFence[1]) {
				indent += ch === "\t" ? 4 : 1;
			}
			codeFence = { char: openFence[2][0], len: openFence[2].length, indent };
			codeRawLines = [rawLine];
			codeLines = [];
			continue;
		}

		if (!trimmed) {
			flushAllText();
			continue;
		}

		if (/^([-*_])\1{2,}$/.test(trimmed)) {
			flushAllText();
			blocks.push({ kind: "hr", raw: trimmed, html: "<hr />" });
			continue;
		}

		const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
		if (headingMatch) {
			flushAllText();
			const level = Math.min(5, Math.max(2, headingMatch[1].length + 1));
			blocks.push({
				kind: "heading",
				raw: trimmed,
				html: `<h${level}>${renderInlineMarkdown(headingMatch[2])}</h${level}>`,
			});
			continue;
		}

		// Pipe table: header row + | --- | --- | separator row
		if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1].trim())) {
			flushAllText();
			const tableRaw = [rawLine, lines[i + 1]];
			const headers = splitPipeRow(trimmed);
			i += 1; // skip separator
			const bodyRows: string[][] = [];
			while (i + 1 < lines.length && lines[i + 1].trim().includes("|") && lines[i + 1].trim() !== "") {
				i += 1;
				tableRaw.push(lines[i]);
				bodyRows.push(splitPipeRow(lines[i]));
			}
			const thead = `<thead><tr>${headers.map((h) => `<th>${renderInlineMarkdown(h)}</th>`).join("")}</tr></thead>`;
			const tbody =
				bodyRows.length > 0
					? `<tbody>${bodyRows
							.map(
								(row) =>
									`<tr>${headers.map((_, col) => `<td>${renderInlineMarkdown(row[col] ?? "")}</td>`).join("")}</tr>`,
							)
							.join("")}</tbody>`
					: "";
			blocks.push({
				kind: "table",
				raw: tableRaw.join("\n").trim(),
				html: `<div class="md-table-wrap"><table>${thead}${tbody}</table></div>`,
			});
			continue;
		}

		const quoteMatch = trimmed.match(/^>\s?(.*)$/);
		if (quoteMatch) {
			flushPara();
			flushList();
			quoteRawLines.push(rawLine);
			quoteLines.push(quoteMatch[1]);
			continue;
		}

		const ulMatch = trimmed.match(/^[-*+]\s+(.+)$/);
		if (ulMatch) {
			flushPara();
			flushQuote();
			if (listTag !== "ul") {
				flushList();
				listTag = "ul";
			}
			listRawLines.push(rawLine);
			listItems.push(ulMatch[1]);
			continue;
		}

		const olMatch = trimmed.match(/^(\d+)\.\s+(.+)$/);
		if (olMatch) {
			flushPara();
			flushQuote();
			if (listTag !== "ol") {
				flushList();
				listTag = "ol";
				olStart = Number(olMatch[1]);
			}
			listRawLines.push(rawLine);
			listItems.push(olMatch[2]);
			continue;
		}

		flushQuote();
		flushList();
		paraLines.push(trimmed);
	}

	if (codeFence !== null) {
		const indent = codeFence.indent;
		blocks.push({
			kind: "code",
			raw: codeRawLines.join("\n").trim(),
			html: `<pre class="md-pre"><code>${escapeHtml(codeLines.map((l) => stripLeadingIndent(l, indent)).join("\n"))}</code></pre>`,
		});
	}
	flushAllText();

	return blocks;
}

export function renderMarkdown(md: string): string {
	const blocks = parseMarkdownBlocks(md);
	return `<div class="md-prose">${blocks.map((block) => block.html).join("")}</div>`;
}

export function renderBilingualMarkdown(translatedMd: string, originalMd: string): string {
	const zhBlocks = parseMarkdownBlocks(translatedMd);
	const enBlocks = parseMarkdownBlocks(originalMd);
	if (zhBlocks.length === 0 && enBlocks.length === 0) {
		return `<div class="bilingual-blocks"></div>`;
	}
	if (zhBlocks.length !== enBlocks.length || zhBlocks.length === 0) {
		return `<div class="thought-body">${renderMarkdown(translatedMd)}</div><div class="thought-original-body">${renderMarkdown(originalMd)}</div>`;
	}

	const items: string[] = [];
	for (let i = 0; i < zhBlocks.length; i++) {
		const zh = zhBlocks[i];
		const en = enBlocks[i];
		if (en.kind === "code" || en.kind === "hr" || zh.raw === en.raw) {
			items.push(`<div class="bilingual-shared md-prose">${zh.html}</div>`);
			continue;
		}
		if (
			zh.kind === "list" &&
			en.kind === "list" &&
			zh.listTag &&
			zh.listItems &&
			en.listItems &&
			zh.listItems.length === en.listItems.length
		) {
			const tag = zh.listTag;
			const openTag = tag === "ol" && (zh.olStart ?? 1) !== 1 ? `<ol class="bilingual-list" start="${zh.olStart}">` : `<${tag} class="bilingual-list">`;
			const listHtml = zh.listItems
				.map((zhItem, idx) => {
					const enItem = en.listItems![idx];
					const enLine = zhItem.trim() !== enItem.trim() ? `<div class="bilingual-en-line">${renderInlineMarkdown(enItem)}</div>` : "";
					return `<li><div class="bilingual-zh-line">${renderInlineMarkdown(zhItem)}</div>${enLine}</li>`;
				})
				.join("");
			items.push(`<div class="bilingual-pair md-prose">${openTag}${listHtml}</${tag}></div>`);
			continue;
		}
		items.push(
			`<div class="bilingual-pair"><div class="bilingual-zh md-prose">${zh.html}</div><div class="bilingual-en md-prose">${en.html}</div></div>`,
		);
	}
	return `<div class="bilingual-blocks">${items.join("")}</div>`;
}
