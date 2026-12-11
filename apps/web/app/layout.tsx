import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = { title: 'Hermes Workspace', description: 'AI engineering orchestration' };

// Theme is applied before paint to avoid a flash; default dark unless the user picked light.
const themeScript = `try{var t=localStorage.getItem('hw-theme');if(t!=='light')document.documentElement.classList.add('dark')}catch(e){document.documentElement.classList.add('dark')}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="id" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
