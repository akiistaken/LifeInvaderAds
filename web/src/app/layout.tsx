import type { Metadata } from "next";
import { Fira_Sans, Fira_Code, Dancing_Script } from "next/font/google";
import "./globals.css";

const firaSans = Fira_Sans({
  variable: "--font-fira-sans",
  subsets: ["latin"],
  weight: ["300", "400", "500", "600", "700"],
});

const firaCode = Fira_Code({
  variable: "--font-fira-code",
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
});

const dancingScript = Dancing_Script({
  variable: "--font-dancing-script",
  subsets: ["latin"],
  weight: ["400", "700"],
});

export const metadata: Metadata = {
  title: "LifeInvader",
  description: "LI manual advertisement app.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const basePath = process.env.NEXT_PUBLIC_BASE_PATH || '';
  const isEmbedded = process.env.NEXT_PUBLIC_EMBEDDED === '1';
  return (
    <html
      lang="en"
      className={`${firaSans.variable} ${firaCode.variable} ${dancingScript.variable} h-full antialiased`}
    >
      <head>
        <link rel="manifest" href={`${basePath}/manifest.json`} />
        <meta name="theme-color" content="#a8112d" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
        <link rel="apple-touch-icon" href={`${basePath}/icon-512.png`} />
      </head>
      <body className="min-h-full flex flex-col font-sans">
        {children}
        {!isEmbedded && (
          <script
            dangerouslySetInnerHTML={{
              __html: `
                if (${process.env.NODE_ENV === 'production'} && 'serviceWorker' in navigator) {
                  window.addEventListener('load', () => {
                    navigator.serviceWorker.register('/sw.js')
                      .then(reg => {
                        reg.update();
                        console.log('[SW] registered:', reg.scope);
                      })
                      .catch(err => console.warn('[SW] registration failed:', err));
                  });
                }
              `,
            }}
          />
        )}
      </body>
    </html>
  );
}
