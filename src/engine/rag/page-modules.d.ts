declare module '@mixmark-io/domino' {
  const domino: { createDocument(html: string): Document };
  export default domino;
}
declare module 'turndown' {
  export default class Turndown {
    constructor(options: { headingStyle: 'atx'; codeBlockStyle: 'fenced' });
    addRule(name: string, rule: { filter: string; replacement: (content: string) => string }): void;
    remove(tags: string[]): void;
    turndown(root: Element): string;
  }
}
