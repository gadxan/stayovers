// Checks how the app reads a booking written in plain words. Run: node scripts/test-written-bookings.js index.html (all names and numbers are made up)
const fs = require("fs"), src = fs.readFileSync(process.argv[2], "utf8");
const a = src.indexOf("/* ---------- a booking written in plain words"), b = src.indexOf("/* ---------- end of the plain-words reader");
const helpers = `const pad=n=>String(n).padStart(2,"0");const toUTC=s=>{const [y,m,d]=s.split("-").map(Number);return Date.UTC(y,m-1,d)};const daysBetween=(a,b)=>Math.round((toUTC(b)-toUTC(a))/86400000);
const addMonths=(ym,k)=>{let [y,m]=ym.split("-").map(Number);m+=k;y+=Math.floor((m-1)/12);m=((m-1)%12+12)%12+1;return y+"-"+pad(m)};const addDays=(s,k)=>{const d=new Date(toUTC(s)+k*86400000);return d.toISOString().slice(0,10)};
const dim=ym=>{const [y,m]=ym.split("-").map(Number);return new Date(Date.UTC(y,m,0)).getUTCDate()};const dow=s=>new Date(toUTC(s)).getUTCDay();const tsh=n=>"TSh "+new Intl.NumberFormat("en-US").format(n);`;
const read = new Function(helpers + src.slice(a, b) + ";return readBooking;")();
const T = "2026-12-27";   // a Sunday
const J = (x, y) => ({checkIn:"2027-01-" + x, checkOut:"2027-01-" + y});
const cases = [
  ["Asha Mohamed, Top, 3 to 6 Jan, 2 guests, 120k a night, 0712 345 678", {guest:"Asha Mohamed", unit:"top", ...J("03","06"), guests:"2", amount:"360000", phone:"0712 345 678", notes:undefined}],
  ["asha top 3-6 jan 120k per night", {guest:"Asha", unit:"top", ...J("03","06"), amount:"360000"}],
  ["John Smith bottom unit from 3rd Jan to 6th Jan 2027 airbnb 450,000 fee 67,500", {guest:"John Smith", unit:"bottom", ...J("03","06"), source:"airbnb", amount:"450000", fees:"67500", notes:undefined}],
  ["Booking for Grace Mushi, upstairs, Jan 3 - Jan 6, total 1.2m", {guest:"Grace Mushi", unit:"top", ...J("03","06"), amount:"1200000", notes:undefined}],
  ["Jan 10-14 Peter Otieno from Nairobi, Kenya, bottom, insta, +254 712 345678, 4 people", {guest:"Peter Otieno", origin:"Nairobi, Kenya", unit:"bottom", source:"instagram", ...J("10","14"), phone:"+254 712 345678", guests:"4", notes:undefined}],
  ["David, 30 Dec - 2 Jan, top, 500000 paid cash", {guest:"David", checkIn:"2026-12-30", checkOut:"2027-01-02", amount:"500000", unit:"top"}],
  ["David 30 dec to 2 jan 2027 top", {guest:"David", checkIn:"2026-12-30", checkOut:"2027-01-02"}],
  ["Fatma tomorrow 3 nights bottom 100k/night", {guest:"Fatma", checkIn:"2026-12-28", checkOut:"2026-12-31", unit:"bottom", amount:"300000"}],
  ["Fatma tonight for 2 nights, top, 90,000 per night, cash", {guest:"Fatma", checkIn:"2026-12-27", checkOut:"2026-12-29", amount:"180000", unit:"top"}],
  ["Juma, juu, kuanzia 3 mpaka 6 Januari, watu wawili, laki 3 na nusu, 0754123456", {guest:"Juma", unit:"top", ...J("03","06"), guests:"2", amount:"350000", phone:"0754123456", notes:undefined}],
  ["Mgeni: Neema Joseph, chini, kesho, usiku 3, elfu 90 kwa usiku", {guest:"Neema Joseph", unit:"bottom", checkIn:"2026-12-28", checkOut:"2026-12-31", amount:"270000"}],
  ["Name: Ali Hassan\nPhone: 0713 111 222\nCheck in: 5 Jan\nCheck out: 9 Jan\nUnit: Top\nGuests: 3\nAmount: 480,000", {guest:"Ali Hassan", phone:"0713 111 222", ...J("05","09"), unit:"top", guests:"3", amount:"480000", notes:undefined}],
  ["Check out 9 Jan, check in 5 Jan, Ali, bottom", {guest:"Ali", ...J("05","09"), unit:"bottom"}],
  ["Maria 3/1 to 6/1 top 300k", {guest:"Maria", ...J("03","06"), amount:"300000", unit:"top"}],
  ["Maria 3/1-6/1 top 300k", {guest:"Maria", ...J("03","06"), amount:"300000"}],
  ["Maria 03/01/2027 - 06/01/2027 top 300k", {guest:"Maria", ...J("03","06"), amount:"300000", phone:undefined}],
  ["Maria 03.01.2027 06.01.2027 top 0712345678", {guest:"Maria", ...J("03","06"), phone:"0712345678"}],
  ["Maria 2027-01-03 2027-01-06 top", {guest:"Maria", ...J("03","06"), phone:undefined}],
  ["Sam, Friday to Sunday, top", {guest:"Sam", checkIn:"2027-01-01", checkOut:"2027-01-03", unit:"top"}],
  ["Sam Fri 8 Jan to Sun 10 Jan top 200k", {guest:"Sam", ...J("08","10"), amount:"200000"}],
  ["Sam from the 3rd to the 6th, bottom", {guest:"Sam", ...J("03","06"), unit:"bottom"}],
  ["Sam 28th to 30th bottom", {guest:"Sam", checkIn:"2026-12-28", checkOut:"2026-12-30"}],
  ["Late one: Rehema stayed 3 Dec to 5 Dec, bottom, 240k", {checkIn:"2026-12-03", checkOut:"2026-12-05", amount:"240000", guest:"Rehema"}],
  ["Asha, top, 3-6 Jan, total 600k, paid 200k", {guest:"Asha", amount:"200000", notes:"Price agreed: TSh 600,000."}],
  ["Asha, top, 3-6 Jan, 600k, not paid yet", {guest:"Asha", amount:undefined, unit:"top"}],
  ["Asha, top, 3-6 Jan, 150k a night, deposit 100k, balance 350k", {amount:"100000", notes:"Price agreed: TSh 450,000. Still to pay: TSh 350,000."}],
  ["Asha, top, 3-6 Jan, $150 a night", {guest:"Asha", amount:undefined, notes:"Price in dollars: $150 a night."}],
  ["Asha, top, 3-6 Jan, 400k, needs airport pickup at 8pm", {guest:"Asha", amount:"400000", notes:"Needs airport pickup at 8pm."}],
  ["Liam O'Brien via agent Musa, 3-6 jan, top, 420k, commission 40k", {guest:"Liam O'Brien", agent:"Musa", source:"agent", fees:"40000", amount:"420000", notes:undefined}],
  ["Referred by Halima: Joyce Kimaro 3-6 jan bottom", {source:"referral", agent:"Halima", guest:"Joyce Kimaro"}],
  ["Chen Wei passport E12345678, top, 3-6 Jan, 2 adults 1 child", {guest:"Chen Wei", idType:"passport", idNumber:"E12345678", guests:"3", notes:undefined}],
  ["Asha and John, top, 3-6 jan", {guest:"Asha and John"}],
  ["ASHA MOHAMED TOP 3 JAN 3 NIGHTS 120K A NIGHT", {guest:"Asha Mohamed", unit:"top", ...J("03","06"), amount:"360000"}],
  ["Asha top 3 jan for a week 900,000/=", {guest:"Asha", ...J("03","10"), amount:"900000", notes:undefined}],
  ["asha", {guest:"Asha", unit:undefined, checkIn:undefined, amount:undefined}],
  ["", {guest:undefined, notes:undefined}],
  ["Hi, I'd like to book the top unit from 3 January to 6 January. We are 2 people. My name is Daniel Weber, my number is +49 151 23456789", {unit:"top", ...J("03","06"), guests:"2", guest:"Daniel Weber", phone:"+49 151 23456789"}],
  ["Asha, top, 3-6 Jan, notes: call before 9, gate code needed", {guest:"Asha", notes:"call before 9, gate code needed"}],
  ["Asha 31 jan to 2 feb top", {checkIn:"2027-01-31", checkOut:"2027-02-02"}],
  ["Asha top this weekend 250k", {guest:"Asha", checkIn:"2027-01-01", checkOut:"2027-01-03", amount:"250000"}],
  ["Asha top 3-6 jan tsh 360000", {amount:"360000", guest:"Asha", notes:undefined}],
  ["Asha top 3-6 jan 360 000", {amount:"360000", guest:"Asha"}],
  ["Asha top 30 feb to 2 mar", {guest:"Asha"}],
  ["Asha, top, 3-6 Jan, commission 40k, total 400k", {amount:"400000", fees:"40000", guest:"Asha", notes:undefined}],
  ["Asha, top, 3-6 Jan, paid 400000, agent fee 40000", {amount:"400000", fees:"40000", guest:"Asha"}],
  ["Top unit for Baraka and family, 3-6 Jan, 5 guests", {guest:"Baraka", guests:"5", unit:"top"}],
  ["3-6 Jan, top, 2 people, 120k a night", {guest:undefined, unit:"top", ...J("03","06"), guests:"2", amount:"360000"}],
  ["Amina 0712345678 bottom 3/1 5/1", {guest:"Amina", phone:"0712345678", ...J("03","05")}],
  ["Amina 255712345678 bottom 3 nights from 3 Jan 100,000 per night", {phone:"255712345678", ...J("03","06"), amount:"300000", guest:"Amina"}],
  ["Amina, bottom, Mon to Thu, 80k per day", {checkIn:"2026-12-28", checkOut:"2026-12-31", amount:"240000"}],
  ["Amina, bottom, Jumatatu mpaka Ijumaa, laki moja kwa usiku", {checkIn:"2026-12-28", checkOut:"2027-01-01", amount:"400000", guest:"Amina"}],
  ["Amina bottom next friday 2 nights", {checkIn:"2027-01-01", checkOut:"2027-01-03"}],
  ["Mary May 3 to May 6 2027 top", {guest:"Mary", checkIn:"2027-05-03", checkOut:"2027-05-06"}],
  ["June Achieng, 5 Jan, 2 nights, bottom", {guest:"June Achieng", ...J("05","07")}],
  ["Room 2 for Zawadi, 3-6 Jan, bottom, 24 hour guard", {guest:"Zawadi", guests:undefined, amount:undefined}],
  ["Asha, top, 3-6 Jan, arriving 2pm, 400k", {guest:"Asha", amount:"400000", notes:"Arriving 2pm."}],
  ["Asha, top, 3-6 Jan, @120k", {amount:"360000"}],
  ["Asha, top, 3-6 Jan, tsh 120,000/night", {amount:"360000", notes:undefined}],
  ["Asha top 3 - 6 January 2027 400k from Kenya", {guest:"Asha", origin:"Kenya", ...J("03","06")}],
  ["José Muñoz, top, 3-6 Jan", {guest:"José Muñoz"}],
  ["Asha, top, 6 Jan to 3 Jan", {guest:"Asha", checkIn:"2027-01-06", checkOut:undefined}],
  ["Paul, top, until 30 Dec", {guest:"Paul", checkIn:undefined, checkOut:"2026-12-30"}],
];
let bad = 0;
for (const [t, want] of cases){
  let r; try { r = read(t, {today:T, checkIn:T}).fields; } catch (e){ r = {ERR:e.stack}; }
  const miss = Object.entries(want).filter(([k, v]) => r[k] !== v);
  if (miss.length || r.ERR){ bad++; console.log("✗", JSON.stringify(t)); if (r.ERR) console.log("  ", r.ERR.slice(0,300)); miss.forEach(([k, v]) => console.log("   ", k, "want", v, "got", r[k])); console.log("    all", JSON.stringify(r)); }
}
// strange input must never break it or take long
const junk = ["¦⟦0⟧", "((((", "a".repeat(5000), "1 ".repeat(2000), "3-6-9-12-15 jan feb", "<img src=x onerror=alert(1)> top", "99/99 32 jan", "0".repeat(3000), "na ".repeat(1500), "John ".repeat(800)];
for (const t of junk){ const s0 = Date.now(); try { read(t, {today:T, checkIn:T}); } catch (e){ bad++; console.log("✗ junk", t.slice(0,30), e.message); } const ms = Date.now() - s0; if (ms > 150){ bad++; console.log("✗ slow", ms, t.slice(0,20)); } }
// LUKU messages. The numbers are made up; only the last four digits of a meter number matter.
const la = src.indexOf("/* ---------- a LUKU message"), lb = src.indexOf("/* ---------- end of the LUKU reader");
const luku = new Function(helpers + src.slice(la, lb) + ";return readLuku;")();
const msg = (m, x = {}) => `LUKU\nJUMA ALI MFANO\nMeter ${m}\nReceipt ${x.r || "9000000000000000001"}\nUnits ${x.u || "140.3"}kWh\n\nToken 0000 1111 2222 3333 4444 \n\nCOST TZS 40,983.61\nVAT 18% TZS 7,377.05\nEWURA 1% TZS 409.84\nREA 3% TZS 1,229.50\n${x.t ?? "TOTAL TZS 50,000"}\nReference 2000000000`;
const L = {unit:"bottom", amount:50000, kwh:140.3, receipt:"9000000000000000001", date:"", several:false};
const lukus = [
  [msg("11111116415"), L], [msg("11111119278"), {...L, unit:"top"}], [msg("11111117605"), {...L, unit:"shared"}], [msg("11111110000"), {...L, unit:""}],
  [msg("11111116415").replace(/\s*\n\s*/g, " "), L], [msg("11111116415").replace(/\s*\n\s*/g, ""), L], [msg("11111116415").replace(/^LUKU\n/, ""), L], [msg("11111116415").toLowerCase(), L],
  [msg("11111116415").replace(/\n/g, "\r\n"), L], [msg("11111116415", {t:""}), L], [msg("11111116415", {t:"TOTAL TZS 1,250,000.00", u:"3,508.4"}), {...L, amount:1250000, kwh:3508.4}],
  [msg("11111116415") + "\nDate 27/12/2026", {...L, date:"2026-12-27"}], [msg("11111116415") + "\n2026-12-26 14:05", {...L, date:"2026-12-26"}], [msg("11111116415") + "\n\n" + msg("11111119278"), {...L, several:true}],
  ["LUKU Mita: 11111119278 Uniti 28.0 Jumla TZS 10,000 Risiti 123456789", {unit:"top", amount:10000, kwh:28, receipt:"123456789"}],
];
for (const [t, want] of lukus){ let r; try { r = luku(t) || {}; } catch (e){ r = {ERR:e.message}; } const miss = Object.entries(want).filter(([k, v]) => r[k] !== v); if (miss.length || r.ERR){ bad++; console.log("✗ LUKU", JSON.stringify(t).slice(0,120), JSON.stringify(miss), JSON.stringify(r)); } }
for (const t of [...cases.map(c => c[0]), ...junk, "", "Asha, top, 3-6 Jan, 400k, guest pays LUKU", "Asha top 3-6 jan meter reading 120"]){ const s0 = Date.now(); if (luku(t)){ bad++; console.log("✗ taken for LUKU", t.slice(0,60)); } if (Date.now() - s0 > 150){ bad++; console.log("✗ slow LUKU", t.slice(0,20)); } }
console.log(`${lukus.length} LUKU messages tried`);
console.log(`${cases.length - Math.min(bad, cases.length)} of ${cases.length} right, ${junk.length} strange texts tried, ${bad} faults`);
