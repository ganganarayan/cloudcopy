const button = 'inline-block px-5 py-2.5 rounded-lg font-medium';

export function SiteFooter() {
  return (
    <footer className="border-t border-slate-800 mt-16">
      <nav aria-label="Policies" className="max-w-4xl mx-auto px-6 py-6 flex flex-wrap gap-x-6 gap-y-2 text-sm text-slate-400">
        <a className="underline hover:text-slate-200" href="/privacy.html">Privacy policy</a>
        <a className="underline hover:text-slate-200" href="/terms.html">Terms of service</a>
        <a className="underline hover:text-slate-200" href="/privacy.html#delete">Delete your data</a>
      </nav>
      <p className="max-w-4xl mx-auto px-6 pb-6 text-sm text-slate-400">
        Divine Leads SaaS is operated by GND APPLY GITA WISDOM EDUCATION (OPC) PRIVATE LIMITED.
      </p>
    </footer>
  );
}

/** Public home page. Google reviewers read it too, so it says plainly what the app does with Drive. */
export function Landing() {
  return (
    <div className="min-h-screen">
      <header className="max-w-4xl mx-auto px-6 py-4 flex items-center justify-between gap-4">
        <span className="text-lg font-semibold">Cloud Copy</span>
        <div className="flex items-center gap-2 text-sm">
          <a className="px-3 py-2 rounded-lg hover:bg-slate-800" href="/signin">Sign in</a>
          <a className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700" href="/signup">Sign up</a>
        </div>
      </header>

      <main className="max-w-4xl mx-auto px-6">
        <section className="py-16 sm:py-24 max-w-2xl">
          <h1 className="text-4xl sm:text-5xl font-semibold leading-tight text-balance">
            Copy your MEGA files to Google Drive
          </h1>
          <p className="mt-5 text-lg text-slate-300">
            Pick files or folders in MEGA, choose a folder in Drive, and Cloud Copy moves the data from cloud to cloud.
            Nothing is downloaded to your computer, and you can close the browser while it runs.
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            <a className={`${button} bg-sky-600 hover:bg-sky-500`} href="/signup">Sign up</a>
            <a className={`${button} border border-slate-700 hover:bg-slate-800`} href="/signin">Sign in</a>
          </div>
        </section>

        <section className="grid gap-8 sm:grid-cols-3">
          <div>
            <h2 className="font-semibold">Built for large transfers</h2>
            <p className="mt-2 text-slate-400">
              An interrupted copy carries on from where it stopped. At Google's daily upload limit it pauses, then continues by itself.
            </p>
          </div>
          <div>
            <h2 className="font-semibold">Keeps things in order</h2>
            <p className="mt-2 text-slate-400">
              Folders and original dates come across, each copy is checked, and files already in Drive can be skipped.
            </p>
          </div>
          <div>
            <h2 className="font-semibold">You stay in control</h2>
            <p className="mt-2 text-slate-400">
              Pause, resume or cancel any file. Your MEGA originals stay where they are unless you choose to move them.
            </p>
          </div>
        </section>

        <section className="mt-16 max-w-2xl">
          <h2 className="text-xl font-semibold">How Cloud Copy uses your Google account</h2>
          <p className="mt-3 text-slate-300">
            You connect Google Drive yourself, on Google's own page. Cloud Copy uses that access to show your folders, see which
            files are already there, create folders, and upload the files you pick. File contents pass through the server during
            a copy and are not kept. Your data is not sold, used for advertising, or used to train AI models.
          </p>
          <p className="mt-3 text-slate-300">
            You can disconnect Drive at any time. The{' '}
            <a className="underline hover:text-white" href="/privacy.html">privacy policy</a> has the details.
          </p>
        </section>
      </main>
      <SiteFooter />
    </div>
  );
}
