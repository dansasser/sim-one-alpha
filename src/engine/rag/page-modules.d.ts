declare module '@mixmark-io/domino' {
  const domino: { createDocument(html: string): Document };
  export default domino;
}
declare module 'turndown' {
  export default class Turndown {
    constructor(options: { headingStyle: 'atx'; codeBlockStyle: 'fenced' });
    remove(tags: string[]): void;
    turndown(root: Element): string;
  }
}
