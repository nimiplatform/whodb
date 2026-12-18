import type { DetailedHTMLProps, HTMLAttributes } from 'react';

interface NimiShellAttributes extends DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> {
  'app-id'?: string;
}

interface NimiModelPillAttributes extends DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> {
  'slot-id'?: string;
}

declare module 'react' {
  namespace JSX {
    interface IntrinsicElements {
      'nimi-shell': NimiShellAttributes;
      'nimi-model-pill': NimiModelPillAttributes;
    }
  }
}

export {};
