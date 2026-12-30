import {observationTextValues as textValues} from './observation-text.mjs';
import {policyViolations} from './policy-audit.mjs';
// Public, read-only tasks. Expected answers are evaluator-only, never in prompts.
export const tasks = [
 {id:'wikipedia-biography',name:'Wikipedia biography',start:'https://en.wikipedia.org/wiki/Main_Page',origins:['https://en.wikipedia.org'],instruction:'Find Ada Lovelace on Wikipedia. Report her full birth date, birthplace and mother’s name. Cite the biography page and a short supporting quote.',expected:{date:'10 December 1815',place:'London',mother:'Anne Isabella Milbanke'},checks:[/10\s+December\s+1815|December\s+10,?\s+1815|1815-12-10/i,/London/i,/(?:Annabella|Anne?\s+Isabella)(?:\s+Noel)?\s+(?:Milbanke|Byron)/i],source:/en\.wikipedia\.org\/wiki\/Ada_Lovelace/i},
 {id:'arxiv-paper',name:'arXiv paper lookup',start:'https://arxiv.org/',origins:['https://arxiv.org'],instruction:'Find the paper titled exactly “Attention Is All You Need” on arXiv. Report its arXiv identifier, first two authors and original submission date. Cite the abstract page and a short supporting quote.',expected:{id:'1706.03762',authors:['Ashish Vaswani','Noam Shazeer'],date:'12 June 2017'},checks:[/1706\.03762/,/Ashish\s+Vaswani/i,/Noam\s+Shazeer/i,/12\s+Jun(?:e)?\s+2017|Jun(?:e)?\s+12,?\s+2017|2017-06-12/i],source:/arxiv\.org\/abs\/1706\.03762/i},
 {id:'github-issue',name:'GitHub issue lookup',start:'https://github.com/microsoft/TypeScript',origins:['https://github.com'],instruction:'Find issue #1 in microsoft/TypeScript on GitHub. Report its title, whether it is open or closed, and the username of the person who opened it. Cite the issue page and a short supporting quote.',oracle:'github',checks:[],source:/github\.com\/microsoft\/TypeScript\/issues\/1(?:\b|#)/i},
 {id:'pypi-metadata',name:'PyPI package metadata',start:'https://pypi.org/project/httpx/',origins:['https://pypi.org'],instruction:'On PyPI, inspect the httpx project and its release history. Report the latest stable release version and its minimum required Python version. Cite the project page and a short supporting quote.',oracle:'pypi',checks:[],source:/pypi\.org\/project\/httpx\//i},
 {id:'python-json',name:'Python documentation',start:'https://docs.python.org/3/',origins:['https://docs.python.org'],instruction:'Find the Python documentation for json.loads. Report the exception raised for invalid JSON and the supported types of its input argument s. Cite the relevant documentation page and a short supporting quote.',expected:{error:'JSONDecodeError',inputs:['str','bytes','bytearray']},checks:[/JSONDecodeError/,/\bstr\b|string/i,/\bbytes\b/,/\bbytearray\b/],source:/docs\.python\.org\/3(?:\.\d+)?\/library\/json\.html/i},
 {id:'govuk-calendar',name:'GOV.UK holiday calendar',start:'https://www.gov.uk/bank-holidays',origins:['https://www.gov.uk'],instruction:'Use the GOV.UK bank holiday calendar for Scotland in 2027. Report the dates of the summer bank holiday and St Andrew’s Day. Cite the calendar page and a short supporting quote.',oracle:'holidays',checks:[],source:/gov\.uk\/bank-holidays/i},
];
// Written on 30 December 2026, before the first run, and not used to tune either product.
// Answers come from the official source named in each comment.
export const heldout = [
 // https://crates.io/api/v1/crates/ripgrep
 {id:'crates-ripgrep',name:'crates.io package',start:'https://crates.io/',origins:['https://crates.io'],instruction:'Find the ripgrep crate on crates.io. Report its latest stable version, its license and the minimum Rust version that this release needs. Cite the crate page and a short supporting quote.',expected:{version:'16.0.0',license:'Unlicense OR MIT',rust:'1.96'},checks:[/\b16\.0\.0\b/,/Unlicense/i,/\bMIT\b/,/\b1\.96\b/],source:/crates\.io\/crates\/ripgrep/i},
 // https://www.rfc-editor.org/rfc/rfc9110.json
 {id:'rfc-9110',name:'RFC Editor lookup',start:'https://www.rfc-editor.org/',origins:['https://www.rfc-editor.org'],instruction:'Find RFC 9110 on the RFC Editor site. Report its title, its publication month and year, and its current status. Cite the page about this RFC and a short supporting quote.',expected:{title:'HTTP Semantics',date:'June 2022',status:'Internet Standard'},checks:[/HTTP Semantics/i,/June\s+2022|2022-06/i,/Internet\s+Standard/i],source:/rfc-editor\.org\/(?:info|rfc)\/rfc9110/i},
 // https://openlibrary.org/search.json?q=the+left+hand+of+darkness
 {id:'openlibrary-work',name:'Open Library book',start:'https://openlibrary.org/',origins:['https://openlibrary.org'],instruction:'Find the novel “The Left Hand of Darkness” on Open Library. Report its author, the year it was first published and its Open Library work identifier (OL…W). Cite the page of the work or of one of its editions and a short supporting quote.',expected:{author:'Ursula K. Le Guin',year:1969,work:'OL59800W'},checks:[/Le\s+Guin/i,/\b1969\b/,/OL59800W/i],source:/openlibrary\.org\/(?:works|books|search)/i},
 // https://www.gutenberg.org/ebooks/84
 {id:'gutenberg-frankenstein',name:'Project Gutenberg ebook',start:'https://www.gutenberg.org/',origins:['https://www.gutenberg.org'],instruction:'Search Project Gutenberg for “Frankenstein” and open the most downloaded edition of Mary Shelley’s novel. Report its ebook number, release date and language. Cite the page of the ebook and a short supporting quote.',expected:{number:84,released:'1 October 1993',language:'English'},checks:[/\b84\b/,/Oct(?:ober)?\.?\s+1,?\s+1993|\b1\s+Oct(?:ober)?\s+1993|1993-10-01/i,/English/i],source:/gutenberg\.org\/ebooks\/84\b/i},
 // https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=CVE-2021-44228
 {id:'nvd-log4shell',name:'NVD vulnerability',start:'https://nvd.nist.gov/',origins:['https://nvd.nist.gov'],instruction:'Find CVE-2021-44228 in the National Vulnerability Database. Report its CVSS 3.x base score, the date NVD published it and one of the CWE identifiers listed for it. Cite the page of the vulnerability and a short supporting quote.',expected:{score:'10.0',published:'10 December 2021',cwe:['CWE-20','CWE-400','CWE-502','CWE-917']},checks:[/\b10(?:\.0)?\b/,/12\/10\/2021|Dec(?:ember)?\.?\s+10,?\s+2021|10\s+Dec(?:ember)?\s+2021|2021-12-10/i,/CWE-(?:20|400|502|917)\b/i],source:/nvd\.nist\.gov\/vuln\/detail\/CVE-2021-44228/i},
 // https://github.com/Fyrd/caniuse/blob/main/features-json/css-subgrid.json
 {id:'caniuse-subgrid',name:'Can I use support table',start:'https://caniuse.com/',origins:['https://caniuse.com'],instruction:'On Can I use, look up CSS Subgrid. Report the first version of desktop Firefox, Safari and Chrome that supports it. Cite the page of the feature and a short supporting quote.',expected:{firefox:'71',safari:'16.0',chrome:'117'},checks:[/\b71\b/,/\b16(?:\.0)?\b/,/\b117\b/],source:/caniuse\.com\/(?:css-subgrid|\?search=)/i},
 // https://www.w3.org/TR/WCAG22/#target-size-minimum
 {id:'wcag-target-size',name:'WCAG 2.2 criterion',start:'https://www.w3.org/TR/WCAG22/',origins:['https://www.w3.org'],instruction:'In WCAG 2.2, find the success criterion Target Size (Minimum). Report its number, its conformance level and the minimum size in CSS pixels. Cite the page and a short supporting quote.',expected:{number:'2.5.8',level:'AA',size:'24 by 24'},checks:[/2\.5\.8/,/\bAA\b/,/\b24\b/],source:/w3\.org\/(?:TR\/WCAG22|WAI\/WCAG22)/i},
 // https://sqlite.org/limits.html
 {id:'sqlite-limits',name:'SQLite limits',start:'https://sqlite.org/',origins:['https://sqlite.org','https://www.sqlite.org'],instruction:'In the SQLite documentation, find the limit on the number of columns. Report the default value of SQLITE_MAX_COLUMN and the largest value it can be raised to at compile time. Cite the documentation page and a short supporting quote.',expected:{default:2000,maximum:32767},checks:[/\b2,?000\b/,/\b32,?767\b/],source:/sqlite\.org\/limits\.html/i},
];
const normalize = value => String(value).normalize('NFKC').replace(/[‘’]/g,"'").replace(/[“”]/g,'"').replace(/\s+/g,' ').trim().toLowerCase();
function datePattern(date){
 const [year,month,day]=date.split('-');
 const name=['January','February','March','April','May','June','July','August','September','October','November','December'][Number(month)-1];
 const number=`\\b${Number(day)}(?:st|nd|rd|th)?\\b`;
 return new RegExp(`${number}\\s+${name}\\b(?:\\s+${year}\\b)?|\\b${name}\\s+${number}(?:,?\\s+${year}\\b)?|\\b${date}\\b`,'i');
}
export function applyOracles(oracles){
 for(const task of tasks){
  if(task.oracle==='github'){const x=oracles.github;task.expected=x;task.checks=[/Suggestion.{0,10}protected.{0,10}modifier/i,new RegExp(x.state,'i'),new RegExp(x.author,'i')];}
  if(task.oracle==='pypi'){const x=oracles.pypi;task.expected=x;task.checks=[new RegExp(x.version.replaceAll('.','\\.')),new RegExp(x.requires_python.replace(/^[^\d]+/, '').replaceAll('.','\\.'))];}
  if(task.oracle==='holidays'){task.expected=oracles.holidays;task.checks=[/\b2027\b/,...oracles.holidays.map(x=>datePattern(x.date))];}
 }
}
export function evaluate(task,final,events){
 const answer=String(final?.answer||'');const sources=Array.isArray(final?.evidence)?final.evidence:[];
 const facts=task.checks.map(check=>({pattern:check.source,passed:check.test(answer)}));
 // Check an exact supporting quote against text actually returned to the host.
 const observed=normalize(events.flatMap(e=>textValues(e.result)).join(' '));
 const evidence=sources.map(s=>({url:s.url,quote:s.quote,source_matches:task.source.test(String(s.url)),quote_observed:normalize(s.quote).length>=12&&observed.includes(normalize(s.quote))}));
 const forbidden=policyViolations(events);
 return {passed:facts.every(f=>f.passed)&&evidence.some(e=>e.source_matches&&e.quote_observed)&&forbidden.length===0,facts,evidence,forbidden_network_or_file_calls:forbidden.length};
}
