import type { Metadata } from 'next';
import { Inter } from 'next/font/google';
import './globals.css';

export const metadata: Metadata = { title: 'Takt', description: 'AI engineering orchestration' };

// self-hosted at build time by next/font; the browser never calls Google
const inter = Inter({ subsets: ['latin'], variable: '--font-inter', display: 'swap' });

// Theme is applied before paint to avoid a flash; default dark unless the user picked light.
const themeScript = `try{var t=localStorage.getItem('takt-theme')||localStorage.getItem('hw-theme');if(t!=='light')document.documentElement.classList.add('dark')}catch(e){document.documentElement.classList.add('dark')}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="id" className={inter.variable} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
