import React, { useMemo } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';

// Configure marked for clean, safe GFM rendering
marked.setOptions({
  gfm: true,
  breaks: true,
  pedantic: false
});

export default function MarkdownView({ content, className = '' }) {
  const html = useMemo(() => {
    if (!content) return '';
    try {
      const parsed = marked.parse(content);
      return DOMPurify.sanitize(parsed, { USE_PROFILES: { html: true } });
    } catch (e) {
      return DOMPurify.sanitize(String(content), { ALLOWED_TAGS: [] });
    }
  }, [content]);

  return (
    <div
      className={`prose-custom ${className}`}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
