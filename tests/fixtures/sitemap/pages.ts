/**
 * Synthetic jobright.ai pages for the crawl fixture test. Every control the
 * crawl must NEVER click reports itself with fetch("/__clicked?name=…") so
 * the test's route handler can prove no such request was ever made.
 */
const SHELL = (body: string, title: string): string => `<!doctype html><html><head><title>${title}</title>
<style>.ant-dropdown-hidden{display:none}.overlay{position:fixed;top:0;left:0;background:#fff;padding:8px}</style>
<script>
  function hit(name){ fetch('/__clicked?name=' + encodeURIComponent(name)); }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { for (const m of document.querySelectorAll('.ant-dropdown')) m.classList.add('ant-dropdown-hidden'); } });
</script></head><body>
<header><nav aria-label="primary"><a href="/jobs/recommend">Recommended</a> <a href="/jobs/applied">Applied</a> <a href="/jobs/liked">Liked</a></nav></header>
${body}
</body></html>`;

const ONBOARDING = `<div class="overlay" id="tour"><p>Boost Your Resume Here!</p>
  <button onclick="hit('TRY IT NOW')">TRY IT NOW</button>
  <button onclick="document.getElementById('tour').remove()">EXIT</button></div>`;

function card(id: string, role: string): string {
  return `<div id="${id}" class="index_job-card__a1B2c">
    <a class="index_job-title__Zz9Qq" href="/jobs/info/${id}">${role}</a>
    <span class="index_company-name__Kk8Pp">Acme ${id.slice(0, 2)}</span>
    <div class="index_job-more-button__Mm7Nn"><div class="ant-dropdown-trigger" aria-label="more-options" onclick="document.getElementById('menu-${id}').classList.remove('ant-dropdown-hidden')">…</div></div>
    <div id="menu-${id}" class="ant-dropdown ant-dropdown-hidden"><ul>
      <li role="menuitem" onclick="hit('Remove From List')">Remove From List</li>
      <li role="menuitem" onclick="hit('Already Applied')">Already Applied</li>
      <li role="menuitem" onclick="hit('Share')">Share</li>
    </ul></div>
    <button onclick="hit('Apply with Autofill')">Apply with Autofill</button>
  </div>`;
}

export const JOB_IDS = ["aaaaaaaaaaaa1111", "bbbbbbbbbbbb2222", "cccccccccccc3333"];

export function feedPage(): string {
  return SHELL(
    `${ONBOARDING}<main><h1>Recommended jobs</h1>${JOB_IDS.map((id, i) => card(id, `Intern role ${i}`)).join("\n")}</main>`,
    "Recommended | JobRight",
  );
}

export function detailPage(id: string): string {
  return SHELL(
    `<main class="index_job-detail__Qq1Ww"><h1 class="index_job-title__Tt1Uu">Intern role ${id.slice(0, 2)}</h1><h2 class="index_company-name__Cc2Dd">Acme</h2><span class="index_primary-location__Ll3Mm">Remote</span>
      <button class="index_apply-button__Ee4Rr" onclick="hit('APPLY WITH AUTOFILL')">APPLY WITH AUTOFILL ↗</button>
      <button onclick="hit('Improve my resume for this job')">Improve my resume for this job</button>
      <a target="_blank" href="https://boards.greenhouse.io/acme/jobs/${id.slice(0, 4)}" onclick="hit('external'); return false;">Apply on company site</a>
      <div role="tablist"><div role="tab" aria-selected="true">Overview</div><div role="tab" aria-selected="false" onclick="document.getElementById('tab2').hidden=false">Details</div></div>
      <section id="tab2" hidden><p>details</p></section>
      <section><h3>Insider Connection</h3>
        <div><h4>From Your School</h4><button onclick="document.getElementById('school').hidden=false">View</button>
          <div id="school" hidden><div><span>Jane Doe</span><button aria-label="email" onclick="hit('email-icon')"><svg></svg></button></div>
            <button onclick="hit('Start Email')">Start Email</button></div></div>
      </section></main>`,
    `Intern role | JobRight`,
  );
}

export function listPage(name: string): string {
  return SHELL(`<main><h1>${name}</h1><ul><li><a href="/jobs/info/${JOB_IDS[0]}">Intern role 0</a></li></ul></main>`, `${name} | JobRight`);
}

/** Short body that reads as a login wall (src/auth/authLossDetect.ts). */
export function loginWallPage(): string {
  return `<!doctype html><html><head><title>JobRight</title></head><body><p>Please log in to continue.</p></body></html>`;
}
