import { randomUUID, randomBytes, randomInt, createHmac, timingSafeEqual } from 'node:crypto';
import { database } from '../lib/attendance-db.js';
import { PublicError, insist, digest, lookupCode, hashCode, verifyCode, schoolDay, dateValue, timeValue, graceValue, uuid, locationValue, campusLocation, CAMPUS, classify, scheduleDays, isSecondSaturday } from '../lib/attendance-core.js';
const cookieNames={admin:'kv_attendance_admin',teacher:'kv_attendance_teacher'};
// Dedicated single-school admin identity; existing code-based admins remain unchanged.
const passwordAdminId='aa4d9e86-f402-4728-83b8-a6c7e82516c2';
function sameSecret(a,b) {return timingSafeEqual(Buffer.from(digest(a),'hex'),Buffer.from(digest(b),'hex'));}
function adminToken(password,codeSecret,nonce=randomBytes(32).toString('hex')) {
 const key=createHmac('sha256',codeSecret).update(password).digest();
 return `${nonce}.${createHmac('sha256',key).update(nonce).digest('hex')}`;
}
function validAdminSession(token,codeSecret) {
 const password=process.env.ATTENDANCE_ADMIN_PASSWORD;
 if(!password || password.length<12 || password.length>200 || !/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(token))return false;
 return sameSecret(token,adminToken(password,codeSecret,token.split('.')[0]));
}

const safeStaff=s=>({id:s.id,name:s.name,role:s.role,active:s.active});
const secret=()=>{ const value=process.env.ATTENDANCE_CODE_SECRET; insist(value && value.length>=32,'Attendance setup is incomplete. Contact your administrator.',503); return value; };
function cookie(res,value,maxAge,role) {const cookieName=cookieNames[role];res.setHeader('Set-Cookie',`${cookieName}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${process.env.NODE_ENV==='production'?'; Secure':''}`);}
async function audit(db,actor,action,target,details) {await db.query('INSERT INTO kv_attendance.audit(actor_id,action,target_id,details) VALUES($1,$2,$3,$4)',[actor.id,action,target,JSON.stringify(details)]);}
async function transaction(pool,fn) {const db=await pool.connect();try{await db.query('BEGIN');const result=await fn(db);await db.query('COMMIT');return result;}catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}}
async function lockTeacher(db,id) {await db.query('SELECT id FROM kv_attendance.staff WHERE id=$1 FOR UPDATE',[id]);}
async function teacher(db,id) {const {rows}=await db.query("SELECT * FROM kv_attendance.staff WHERE id=$1 AND role='teacher'",[uuid(id)]);insist(rows[0],'Teacher not found.',404);return rows[0];}
async function schedule(db,id,day) {
 const holiday=(await db.query('SELECT reason FROM kv_attendance.school_holidays WHERE day=$1',[day])).rows[0];
 if(holiday)return {kind:'day_off',source:'school_holiday',reason:holiday.reason};
 if(isSecondSaturday(day))return {kind:'day_off',source:'school_closure',reason:'School closed — second Saturday'};
 const leave=(await db.query(`SELECT * FROM kv_attendance.leave_requests WHERE teacher_id=$1 AND status='approved' AND start_day <= $2 AND end_day >= $2 ORDER BY start_day DESC LIMIT 1`,[id,day])).rows[0];
 if(leave)return {kind:'day_off',source:'approved_leave',reason:'Approved leave'};
 const over=(await db.query('SELECT *,day::text FROM kv_attendance.overrides WHERE teacher_id=$1 AND day=$2',[id,day])).rows[0];
 if(over) return {...over,kind:over.day_off?'day_off':'scheduled',source:'override'};
 const version=(await db.query('SELECT id FROM kv_attendance.schedule_versions WHERE teacher_id=$1 AND effective_from<=$2 ORDER BY effective_from DESC LIMIT 1',[id,day])).rows[0];
 if(!version)return {kind:'missing'};
 const weekday=new Date(`${day}T12:00:00Z`).getUTCDay()||7;
 const rule=(await db.query('SELECT * FROM kv_attendance.schedule_days WHERE version_id=$1 AND weekday=$2',[version.id,weekday])).rows[0];
 return rule?{...rule,kind:'scheduled',source:'weekly'}:{kind:'day_off'};
}
async function entry(db,id,day) {return (await db.query('SELECT *,day::text FROM kv_attendance.entries WHERE teacher_id=$1 AND day=$2',[id,day])).rows[0]||null;}
async function pendingRequest(db,entryId) {return (await db.query("SELECT *, requested_checked_in_at AT TIME ZONE 'Asia/Kolkata' AS requested_local_time FROM kv_attendance.on_time_requests WHERE entry_id=$1 AND status='pending' ORDER BY created_at DESC LIMIT 1",[entryId])).rows[0]||null;}
function requestedCheckIn(day,value) {
 const requestedTime=timeValue(value);
 const instant=new Date(`${day}T${requestedTime}:00+05:30`);
 insist(Number.isFinite(instant.getTime()),'Choose a valid requested attendance time.');
 return instant;
}
function monthValue(value) {insist(typeof value==='string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value),'Choose a valid month.');return value;}
function leaveRange(startValue,endValue,today) {
 const start=dateValue(startValue),end=dateValue(endValue);
 const minimumStart=new Date(`${today}T00:00:00Z`);minimumStart.setUTCDate(minimumStart.getUTCDate()+7);
 insist(start>=minimumStart.toISOString().slice(0,10),'Leave must be applied for at least 7 days in advance.');insist(end>=start,'Leave end date must be the same as or after the start date.');
 insist(start.slice(0,7)===end.slice(0,7),'Apply separately for each calendar month.');
 const continuousDays=Math.floor((new Date(`${end}T00:00:00Z`)-new Date(`${start}T00:00:00Z`))/86400000)+1;
 insist(continuousDays<=31,'A leave request can be up to 31 days.');return {start,end,continuousDays,month:start.slice(0,7)};
}
async function paidLeaveUsed(db,teacherId,month,excludeId=null) {
 const start=`${month}-01`;const {rows:[total]}=await db.query(`SELECT COALESCE(SUM(paid_days),0)::int AS days FROM kv_attendance.leave_requests
  WHERE teacher_id=$1 AND status='approved' AND start_day >= $2::date AND start_day < ($2::date + interval '1 month')${excludeId?' AND id <> $3':''}`,[teacherId,start,...(excludeId?[excludeId]:[])]);return total.days;
}
async function leaveConflicts(db,teacherId,startDay,endDay,excludeId=null) {
 const params=[teacherId,startDay,endDay];
 let excluded='';if(excludeId){params.push(excludeId);excluded=' AND l.id <> $4';}
 return (await db.query(`SELECT s.name,l.status,l.start_day::text,l.end_day::text FROM kv_attendance.leave_requests l
   JOIN kv_attendance.staff s ON s.id=l.teacher_id WHERE l.teacher_id <> $1 AND l.status IN ('pending','approved')
   AND l.start_day <= $3::date AND l.end_day >= $2::date${excluded} ORDER BY s.name,l.start_day`,params)).rows;
}
async function monthlySummary(db,teacherId,month,today) {
async function monthlySummary(db,teacherId,month,today,isActive=true) {
 const start=`${month}-01`;
 const {rows:[totals]}=await db.query(`SELECT count(*)::int AS present, COALESCE(SUM(CASE WHEN status='late' THEN 1 ELSE 0 END),0)::int AS late
   FROM kv_attendance.entries WHERE teacher_id=$1 AND day >= $2::date AND day < ($2::date + interval '1 month')`,[teacherId,start]);
 const monthEntries=(await db.query(`SELECT day::text,status FROM kv_attendance.entries WHERE teacher_id=$1
   AND day >= $2::date AND day < ($2::date + interval '1 month') ORDER BY day`,[teacherId,start])).rows;
 const lateDates=monthEntries.filter(record=>record.status==='late').map(record=>record.day);
 const {rows:[leave]}=await db.query(`SELECT COALESCE(SUM(paid_days),0)::int AS paid_leave,
   COALESCE(SUM(salary_deduction_days),0)::int AS deduction_leave
   FROM kv_attendance.leave_requests WHERE teacher_id=$1 AND status='approved'
   AND start_day >= $2::date AND start_day < ($2::date + interval '1 month')`,[teacherId,start]);
 let automaticLeaves=0;
 let automaticLeaves=0,automaticLeaveDates=[];
 try{
  const {rows:[deductions]}=await db.query('SELECT count(*)::int AS automatic_leaves FROM kv_attendance.automatic_leave_deductions WHERE teacher_id=$1 AND month=$2',[teacherId,start]);
  automaticLeaves=deductions.automatic_leaves;
  const {rows:deductions}=await db.query('SELECT leave_date::text FROM kv_attendance.automatic_leave_deductions WHERE teacher_id=$1 AND month=$2 ORDER BY leave_date',[teacherId,start]);
  automaticLeaveDates=deductions.map(item=>item.leave_date);automaticLeaves=automaticLeaveDates.length;
 }catch(error){
  // Let teachers continue to view attendance if an older database branch has
  // not yet received the optional automatic-leave migration.
  if(error?.code!=='42P01')throw error;
 }
 const end=new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5,7)),0)).toISOString().slice(0,10);
 const asOf=end<today?end:today;
 const entries=(await db.query(`SELECT day::text,status FROM kv_attendance.entries WHERE teacher_id=$1
   AND day >= $2::date AND day <= $3::date`,[teacherId,start,asOf])).rows;
 const entryByDay=new Map(entries.map(record=>[record.day,record]));
 const [scheduleRows,overrideRows,holidayRows,leaveRows]=await Promise.all([
  db.query(`SELECT v.effective_from::text,d.weekday FROM kv_attendance.schedule_versions v
    JOIN kv_attendance.schedule_days d ON d.version_id=v.id WHERE v.teacher_id=$1 AND v.effective_from<=$2::date
    ORDER BY v.effective_from`,[teacherId,asOf]),
  db.query('SELECT day::text,day_off FROM kv_attendance.overrides WHERE teacher_id=$1 AND day >= $2::date AND day <= $3::date',[teacherId,start,asOf]),
  db.query('SELECT day::text FROM kv_attendance.school_holidays WHERE day >= $1::date AND day <= $2::date',[start,asOf]),
  db.query(`SELECT start_day::text,end_day::text FROM kv_attendance.leave_requests WHERE teacher_id=$1 AND status='approved'
    AND start_day <= $3::date AND end_day >= $2::date`,[teacherId,start,asOf])
    AND start_day <= $3::date AND end_day >= $2::date`,[teacherId,start,end])
 ]);
 const versions=[];
 for(const rule of scheduleRows.rows){let version=versions.find(item=>item.effectiveFrom===rule.effective_from);if(!version){version={effectiveFrom:rule.effective_from,weekdays:new Set()};versions.push(version);}version.weekdays.add(rule.weekday);}
 const overrides=new Map(overrideRows.rows.map(item=>[item.day,item.day_off]));
 const holidays=new Set(holidayRows.rows.map(item=>item.day));
 let scheduledDays=0,absent=0;
 let scheduledDays=0;const absentDates=[];
 for(let cursor=new Date(`${start}T12:00:00Z`);cursor.toISOString().slice(0,10)<=asOf;cursor.setUTCDate(cursor.getUTCDate()+1)){
  const day=cursor.toISOString().slice(0,10),weekday=cursor.getUTCDay()||7;
  const secondSaturday=weekday===6&&cursor.getUTCDate()>=8&&cursor.getUTCDate()<=14;
  const approvedLeave=leaveRows.rows.some(leave=>leave.start_day<=day&&leave.end_day>=day);
  if(holidays.has(day)||secondSaturday||approvedLeave||overrides.get(day)===true)continue;
  const overridden=overrides.has(day);
  const version=[...versions].reverse().find(item=>item.effectiveFrom<=day);
  const scheduled=overridden||(version&&version.weekdays.has(weekday));
  if(scheduled){scheduledDays++;if(day<today&&!entryByDay.has(day))absent++;}
  if(scheduled){scheduledDays++;if(isActive&&day<today&&!entryByDay.has(day))absentDates.push(day);}
 }
 return {month,present:totals.present,late:totals.late,absent,scheduledDays,paidLeaveDays:leave.paid_leave,
   salaryDeductionLeaveDays:leave.deduction_leave,automaticLeaves,allowedLeaves:1};
 const leaveDates=[];
 for(const leave of leaveRows.rows){
  const from=leave.start_day>start?leave.start_day:start,to=leave.end_day<end?leave.end_day:end;
  for(let cursor=new Date(`${from}T12:00:00Z`);cursor.toISOString().slice(0,10)<=to;cursor.setUTCDate(cursor.getUTCDate()+1))leaveDates.push(cursor.toISOString().slice(0,10));
 }
 return {month,present:monthEntries.length,late:lateDates.length,absent:isActive?absentDates.length:null,
   scheduledDays:isActive?scheduledDays:null,paidLeaveDays:leave.paid_leave,salaryDeductionLeaveDays:leave.deduction_leave,
   automaticLeaves,automaticLeaveDates,allowedLeaves:1,lateDates,absentDates,leaveDates};
}
async function syncAutomaticLeaveDeductions(db,teacherId,day) {
 const month=day.slice(0,7),start=`${month}-01`;
 const {rows:[count]}=await db.query(`SELECT count(*)::int AS total FROM kv_attendance.entries
   WHERE teacher_id=$1 AND status='late' AND day >= $2::date AND day < ($2::date + interval '1 month')`,[teacherId,start]);
 const groups=Math.floor(count.total/3);
 for(let group=1;group<=groups;group++){
  const {rows:[trigger]}=await db.query(`SELECT id,day::text FROM kv_attendance.entries WHERE teacher_id=$1 AND status='late'
    AND day >= $2::date AND day < ($2::date + interval '1 month') ORDER BY checked_in_at,id OFFSET $3 LIMIT 1`,[teacherId,start,group*3-1]);
  await db.query(`INSERT INTO kv_attendance.automatic_leave_deductions(id,teacher_id,month,late_group,triggered_by_entry,leave_date)
    VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(teacher_id,month,late_group) DO UPDATE SET triggered_by_entry=excluded.triggered_by_entry,leave_date=excluded.leave_date`,[randomUUID(),teacherId,start,group,trigger.id,trigger.day]);
 }
 await db.query('DELETE FROM kv_attendance.automatic_leave_deductions WHERE teacher_id=$1 AND month=$2 AND late_group>$3',[teacherId,start,groups]);
 return groups;
}
async function allocateTeacherCode(db,codeSecret,requested) {
 // Serialize code allocation across all API instances; uniqueness also holds in SQL.
 await db.query('SELECT pg_advisory_xact_lock(72643109)');
 const used=new Set((await db.query('SELECT code_lookup FROM kv_attendance.staff')).rows.map(s=>s.code_lookup));
 if(requested!==undefined){
  insist(typeof requested==='string' && /^\d{4}$/.test(requested),'Enter exactly four digits (for example, 0427).');
  insist(!used.has(lookupCode(requested,codeSecret)),'That code is already in use. Choose another four-digit code.',409);
  return requested;
 }
 const start=randomInt(10000);
 for(let i=0;i<10000;i++){const code=String((start+i)%10000).padStart(4,'0');if(!used.has(lookupCode(code,codeSecret)))return code;}
 throw new PublicError('All four-digit codes are in use. Contact your administrator.',409);
}
async function rateLimit(db,keys) {
 for(const key of keys){const {rows}=await db.query(`INSERT INTO kv_attendance.login_limits(bucket,attempts) VALUES($1,1)
 ON CONFLICT(bucket) DO UPDATE SET attempts=CASE WHEN kv_attendance.login_limits.window_start<now()-interval '15 minutes' THEN 1 ELSE kv_attendance.login_limits.attempts+1 END,
 window_start=CASE WHEN kv_attendance.login_limits.window_start<now()-interval '15 minutes' THEN now() ELSE kv_attendance.login_limits.window_start END RETURNING attempts`,[key]);
 insist(rows[0].attempts<=15,'Too many sign-in attempts. Try again in 15 minutes.',429);}
}
export function createHandler({getDatabase=database,clock=()=>new Date()}={}) {
return async function handler(req,res) {
 res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
 if(req.method!=='POST'){res.setHeader('Allow','POST');return res.status(405).json({error:'Method not allowed.'});}
 try {
  insist(String(req.headers['content-type']||'').startsWith('application/json'),'JSON request required.',415);
  if(req.headers.origin){const configured=(process.env.ATTENDANCE_ALLOWED_ORIGINS||'').split(',').filter(Boolean);const origin=new URL(req.headers.origin);insist(configured.length?configured.includes(origin.origin):origin.host===req.headers.host,'Request origin is not allowed.',403);}
  const body=typeof req.body==='string'?JSON.parse(req.body):req.body;insist(body && typeof body.action==='string','Action required.');
  const pool=getDatabase();const codeSecret=secret();const now=clock();const today=schoolDay(now);
  if(body.action==='adminLogin') {
   const password=process.env.ATTENDANCE_ADMIN_PASSWORD;
   insist(typeof password==='string' && password.length>=12 && password.length<=200,'Admin password is not configured. Add ATTENDANCE_ADMIN_PASSWORD in Vercel (12–200 characters), then redeploy.',503);
   insist(typeof body.password==='string' && body.password.length<=200,'Enter your admin password.');
   const ip=process.env.ATTENDANCE_TRUST_PROXY==='true'?String(req.headers['x-forwarded-for']||'unknown').split(',')[0]:req.socket?.remoteAddress||'shared';
   const buckets=[digest(`admin-ip:${ip}`),digest('admin-password-login')];
   await rateLimit(pool,buckets);
   insist(sameSecret(body.password,password),'Incorrect admin password.',401);
   const token=adminToken(password,codeSecret);
   const loggedIn=await transaction(pool,async db=>{
    const created=await db.query("INSERT INTO kv_attendance.staff(id,name,role,code_lookup,code_hash) VALUES($1,'School Administrator','admin','environment-admin-password','disabled') ON CONFLICT(id) DO NOTHING RETURNING id",[passwordAdminId]);
    const record=(await db.query('SELECT * FROM kv_attendance.staff WHERE id=$1 FOR UPDATE',[passwordAdminId])).rows[0];
    insist(record?.active && record.role==='admin','Administrator access is disabled.',403);
    if(created.rows.length)await audit(db,record,'password_admin_created',record.id,{});
    await db.query("INSERT INTO kv_attendance.sessions(token_hash,staff_id,expires_at) VALUES($1,$2,now()+interval '12 hours')",[digest(token),record.id]);return record;
   });
   await pool.query('UPDATE kv_attendance.login_limits SET attempts=GREATEST(0,attempts-1) WHERE bucket=ANY($1::text[])',[buckets]);
   cookie(res,token,43200,'admin');return res.status(200).json({staff:safeStaff(loggedIn)});
  }
  if(body.action==='login') {
   insist(typeof body.code==='string' && body.code.length<=100,'Enter your staff code.');
   const lookup=lookupCode(body.code,codeSecret);
   const ip=process.env.ATTENDANCE_TRUST_PROXY==='true'?String(req.headers['x-forwarded-for']||'unknown').split(',')[0]:req.socket?.remoteAddress||'shared';
   await rateLimit(pool,[digest(`ip:${ip}`),digest(`code:${lookup}`)]);
   const token=randomBytes(32).toString('hex');
   const loggedIn=await transaction(pool,async db=>{
    const record=(await db.query('SELECT * FROM kv_attendance.staff WHERE code_lookup=$1 AND active=true FOR UPDATE',[lookup])).rows[0];
    insist(record && verifyCode(body.code,record.code_hash),'Code not recognized. Contact your administrator.',401);
    insist(record.role==='teacher','Use your admin password on the administrator sign-in page.',403);
    await db.query("INSERT INTO kv_attendance.sessions(token_hash,staff_id,expires_at) VALUES($1,$2,now()+interval '12 hours')",[digest(token),record.id]);return record;
   });
   // Successful staff sign-ins must not exhaust a shared school network's failure budget.
   await pool.query('UPDATE kv_attendance.login_limits SET attempts=GREATEST(0,attempts-1) WHERE bucket=ANY($1::text[])',[[digest(`ip:${ip}`),digest(`code:${lookup}`)]]);
   cookie(res,token,43200,'teacher');
   return res.status(200).json({staff:safeStaff(loggedIn)});
  }
  insist(body.session==='admin' || body.session==='teacher','Choose the admin or teacher sign-in page.',400);
  const sessionKind=body.session;const cookieName=cookieNames[sessionKind];
  const token=String(req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith(cookieName+'='))?.slice(cookieName.length+1)||'';
  const staff=(await pool.query('SELECT s.* FROM kv_attendance.sessions t JOIN kv_attendance.staff s ON s.id=t.staff_id WHERE t.token_hash=$1 AND t.expires_at>now() AND s.active=true',[digest(token)])).rows[0];
  insist(staff,'Please sign in to continue.',401);
  insist(staff.role===sessionKind,'Please sign in on the correct attendance page.',403);
  if(staff.id===passwordAdminId)insist(validAdminSession(token,codeSecret),'Please sign in again with the current admin password.',401);
  if(body.action==='logout'){await pool.query('DELETE FROM kv_attendance.sessions WHERE token_hash=$1',[digest(token)]);cookie(res,'',0,sessionKind);return res.status(200).json({ok:true});}
  if(body.action==='me'){
   const currentEntry=staff.role==='teacher'?await entry(pool,staff.id,today):null;
   return res.status(200).json({staff:safeStaff(staff),today,serverTime:now.toISOString(),locationPolicy:CAMPUS,schedule:staff.role==='teacher'?await schedule(pool,staff.id,today):null,entry:currentEntry,correction:currentEntry?await pendingRequest(pool,currentEntry.id):null});
  }
  if(body.action==='history'){
   insist(staff.role==='teacher','Teacher access required.',403);
   const month=monthValue(body.month||today.slice(0,7)),start=`${month}-01`;
   const entries=(await pool.query(`SELECT e.*,e.day::text FROM kv_attendance.entries e WHERE e.teacher_id=$1 AND e.day >= $2::date AND e.day < ($2::date + interval '1 month') ORDER BY e.day DESC LIMIT 60`,[staff.id,start])).rows;
   let automaticLeaves=0;
   try{automaticLeaves=(await pool.query('SELECT count(*)::int AS total FROM kv_attendance.automatic_leave_deductions WHERE teacher_id=$1 AND month=$2',[staff.id,start])).rows[0].total;}catch(error){if(error?.code!=='42P01')console.error('Monthly automatic leave lookup failed:',error.code||error.name);}
   return res.status(200).json({month,summary:{month,present:entries.length,late:entries.filter(record=>record.status==='late').length,allowedLeaves:1,automaticLeaves},entries});
  }
  if(body.action==='leaveHistory'){
   insist(staff.role==='teacher','Teacher access required.',403);
   return res.status(200).json({requests:(await pool.query('SELECT *,start_day::text,end_day::text FROM kv_attendance.leave_requests WHERE teacher_id=$1 ORDER BY created_at DESC LIMIT 30',[staff.id])).rows});
  }
  if(body.action==='leaveAvailability'){
   insist(staff.role==='teacher','Teacher access required.',403);
   const range=leaveRange(body.startDay,body.endDay,today);
   return res.status(200).json({conflicts:await leaveConflicts(pool,staff.id,range.start,range.end)});
  }
  if(body.action==='applyLeave'){
   insist(staff.role==='teacher','Teacher access required.',403);
   const range=leaveRange(body.startDay,body.endDay,today),reason=String(body.reason||'').trim();
   insist(reason.length>=3&&reason.length<=500,'Enter a reason between 3 and 500 characters.');
   const request=await transaction(pool,async db=>{
    const overlap=(await db.query(`SELECT id FROM kv_attendance.leave_requests WHERE teacher_id=$1 AND status IN ('pending','approved')
      AND start_day <= $3::date AND end_day >= $2::date LIMIT 1`,[staff.id,range.start,range.end])).rows[0];
    insist(!overlap,'You already have a leave request for one or more of these dates.',409);
    const {rows}=await db.query(`INSERT INTO kv_attendance.leave_requests(id,teacher_id,start_day,end_day,reason,continuous_days)
      VALUES($1,$2,$3,$4,$5,$6) RETURNING *,start_day::text,end_day::text`,[randomUUID(),staff.id,range.start,range.end,reason,range.continuousDays]);
    await audit(db,staff,'leave_requested',rows[0].id,{startDay:range.start,endDay:range.end,continuousDays:range.continuousDays,reason});return rows[0];
   });
   return res.status(200).json({request,conflicts:await leaveConflicts(pool,staff.id,range.start,range.end)});
  }
  if(body.action==='checkin') {
   insist(staff.role==='teacher','Teacher access required.',403);
   const result=await transaction(pool,async db=>{
    await lockTeacher(db,staff.id);
    insist((await teacher(db,staff.id)).active,'Teacher is inactive.',403);
    insist((await db.query('SELECT token_hash FROM kv_attendance.sessions WHERE token_hash=$1 AND expires_at>now()',[digest(token)])).rows.length,'Please sign in again.',401);
    // Recompute after locking: a queued request must use the actual server date/time.
    const received=clock();const day=schoolDay(received);const existing=await entry(db,staff.id,day);if(existing)return existing;
    const loc=campusLocation(locationValue(body.location,received));const plan=await schedule(db,staff.id,day);
    insist(plan.kind==='scheduled',plan.kind==='missing'?'Your schedule has not been configured. Contact admin.':'No attendance is required today.',409);
    const timing=classify(day,plan.arrival,plan.grace_minutes,received);
    const {rows}=await db.query(`INSERT INTO kv_attendance.entries(id,teacher_id,day,checked_in_at,approved_arrival_at,grace_minutes,late_after_at,status,late_seconds,latitude,longitude,accuracy_meters,location_captured_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *,day::text`,[randomUUID(),staff.id,day,received,timing.approved,plan.grace_minutes,timing.cutoff,timing.status,timing.lateSeconds,loc.latitude,loc.longitude,loc.accuracy,loc.capturedAt]);if(rows[0].status==='late'){const automaticLeaves=await syncAutomaticLeaveDeductions(db,staff.id,day);if(automaticLeaves)await audit(db,staff,'automatic_leave_checked',rows[0].id,{month:day.slice(0,7),automaticLeaves});}return rows[0];
   });return res.status(200).json({entry:result});
  }
  if(body.action==='requestOnTime') {
   insist(staff.role==='teacher','Teacher access required.',403);
   const request=await transaction(pool,async db=>{
    const entryId=uuid(body.entryId);
    const record=(await db.query('SELECT *,day::text FROM kv_attendance.entries WHERE id=$1 AND teacher_id=$2 FOR UPDATE',[entryId,staff.id])).rows[0];
    insist(record,'Attendance record not found.',404);
    insist(record.status==='late','Only a late attendance record can be submitted for approval.',409);
    const existing=await pendingRequest(db,record.id);
    insist(!existing,'Your request is already waiting for admin approval.',409);
    const reason=String(body.reason||'').trim();
    insist(reason.length>=3 && reason.length<=500,'Enter a reason between 3 and 500 characters.');
    const requestedAt=requestedCheckIn(record.day,body.requestedTime);
    const {rows}=await db.query(`INSERT INTO kv_attendance.on_time_requests(id,entry_id,teacher_id,requested_checked_in_at,reason)
      VALUES($1,$2,$3,$4,$5) RETURNING *, requested_checked_in_at AT TIME ZONE 'Asia/Kolkata' AS requested_local_time`,[randomUUID(),record.id,staff.id,requestedAt,reason]);
    await audit(db,staff,'on_time_requested',record.id,{requestedCheckedInAt:requestedAt.toISOString(),reason});
    return rows[0];
   });
   return res.status(200).json({request});
  }
  insist(staff.role==='admin','Administrator access required.',403);
  if(body.action==='dashboard') {
   const day=dateValue(body.day||today),month=monthValue(body.month||day.slice(0,7));const teachers=(await pool.query("SELECT id,name,active FROM kv_attendance.staff WHERE role='teacher' AND (created_at AT TIME ZONE 'Asia/Kolkata')::date<=$1 ORDER BY name",[day])).rows;
   const rows=await Promise.all(teachers.map(async t=>({...t,schedule:await schedule(pool,t.id,day),entry:await entry(pool,t.id,day),monthly:await monthlySummary(pool,t.id,month,today)})));
   const rows=await Promise.all(teachers.map(async t=>({...t,schedule:await schedule(pool,t.id,day),entry:await entry(pool,t.id,day),monthly:await monthlySummary(pool,t.id,month,today,t.active)})));
   const requests=(await pool.query(`SELECT r.*, r.requested_checked_in_at AT TIME ZONE 'Asia/Kolkata' AS requested_local_time,
      e.day::text, e.checked_in_at AS original_checked_in_at, e.status AS original_status, s.name AS teacher_name
      FROM kv_attendance.on_time_requests r
      JOIN kv_attendance.entries e ON e.id=r.entry_id
      JOIN kv_attendance.staff s ON s.id=r.teacher_id
      WHERE r.status='pending' ORDER BY r.created_at ASC`)).rows;
   const leaveRequests=(await pool.query(`SELECT l.*,l.start_day::text,l.end_day::text,s.name AS teacher_name FROM kv_attendance.leave_requests l
      JOIN kv_attendance.staff s ON s.id=l.teacher_id WHERE l.status='pending' ORDER BY l.created_at ASC`)).rows;
   for(const leaveRequest of leaveRequests)leaveRequest.conflicts=await leaveConflicts(pool,leaveRequest.teacher_id,leaveRequest.start_day,leaveRequest.end_day,leaveRequest.id);
   const upcomingLeaves=(await pool.query(`SELECT l.start_day::text,l.end_day::text,s.name AS teacher_name FROM kv_attendance.leave_requests l
      JOIN kv_attendance.staff s ON s.id=l.teacher_id WHERE l.status='approved' AND l.end_day >= $1::date AND l.start_day < ($1::date + interval '14 days')
      ORDER BY l.start_day,s.name`,[today])).rows;
   const holidays=(await pool.query('SELECT day::text,reason FROM kv_attendance.school_holidays WHERE day >= $1 ORDER BY day LIMIT 30',[today])).rows;
   return res.status(200).json({day,month,teachers:rows,requests,leaveRequests,upcomingLeaves,holidays});
  }
  if(body.action==='saveHoliday'){
   const day=dateValue(body.day);insist(day>=today,'Holidays must be today or later.');const reason=String(body.reason||'').trim();insist(reason.length>0&&reason.length<=300,'Enter a holiday reason (up to 300 characters).');
   await transaction(pool,async db=>{await db.query(`INSERT INTO kv_attendance.school_holidays(day,reason,created_by) VALUES($1,$2,$3) ON CONFLICT(day) DO UPDATE SET reason=excluded.reason,created_by=excluded.created_by`,[day,reason,staff.id]);await audit(db,staff,'holiday_saved',staff.id,{day,reason});});return res.status(200).json({ok:true});
  }
  if(body.action==='deleteHoliday'){
   const day=dateValue(body.day);insist(day>=today,'Past holidays cannot be deleted.');await transaction(pool,async db=>{const deleted=(await db.query('DELETE FROM kv_attendance.school_holidays WHERE day=$1 RETURNING reason',[day])).rows[0];if(deleted)await audit(db,staff,'holiday_deleted',staff.id,{day,reason:deleted.reason});});return res.status(200).json({ok:true});
  }
  if(body.action==='reviewLeaveRequest'){
   const decision=String(body.decision||'');insist(decision==='approved'||decision==='rejected','Choose approval or rejection.');
   const reviewNote=String(body.reviewNote||'').trim();insist(reviewNote.length<=500,'Admin note must be 500 characters or fewer.');
   const result=await transaction(pool,async db=>{
    const requestId=uuid(body.requestId);const request=(await db.query('SELECT *,start_day::text,end_day::text FROM kv_attendance.leave_requests WHERE id=$1 FOR UPDATE',[requestId])).rows[0];
    insist(request,'Leave request not found.',404);insist(request.status==='pending','This leave request has already been reviewed.',409);
    const conflicts=await leaveConflicts(db,request.teacher_id,request.start_day,request.end_day,request.id);
    let paidDays=0,deductionDays=0;if(decision==='approved'){const used=await paidLeaveUsed(db,request.teacher_id,request.start_day.slice(0,7),request.id);paidDays=Math.min(Math.max(0,1-used),request.continuous_days);deductionDays=request.continuous_days-paidDays;}
    const {rows}=await db.query(`UPDATE kv_attendance.leave_requests SET status=$2,paid_days=$3,salary_deduction_days=$4,reviewed_by=$5,reviewed_at=$6,review_note=$7 WHERE id=$1 RETURNING *,start_day::text,end_day::text`,[request.id,decision,paidDays,deductionDays,staff.id,clock(),reviewNote||null]);
    await audit(db,staff,`leave_${decision}`,request.id,{startDay:request.start_day,endDay:request.end_day,continuousDays:request.continuous_days,paidDays,deductionDays,reviewNote:reviewNote||null,conflicts});return {...rows[0],conflicts};
   });return res.status(200).json({request:result});
  }
  if(body.action==='reviewOnTimeRequest') {
   const decision=String(body.decision||'');
   insist(decision==='approved' || decision==='rejected','Choose approval or rejection.');
   const reviewNote=String(body.reviewNote||'').trim();
   insist(reviewNote.length<=500,'Admin note must be 500 characters or fewer.');
   const result=await transaction(pool,async db=>{
    const requestId=uuid(body.requestId);
    const request=(await db.query(`SELECT r.*, e.day::text, e.checked_in_at, e.status AS entry_status, e.late_seconds
      FROM kv_attendance.on_time_requests r JOIN kv_attendance.entries e ON e.id=r.entry_id
      WHERE r.id=$1 FOR UPDATE`,[requestId])).rows[0];
    insist(request,'Approval request not found.',404);
    insist(request.status==='pending','This request has already been reviewed.',409);
    const reviewedAt=clock();
    if(decision==='approved'){
      await db.query("UPDATE kv_attendance.entries SET checked_in_at=$2,status='on_time',late_seconds=0 WHERE id=$1",[request.entry_id,request.requested_checked_in_at]);
      await syncAutomaticLeaveDeductions(db,request.teacher_id,request.day);
    }
    const {rows}=await db.query(`UPDATE kv_attendance.on_time_requests
      SET status=$2, reviewed_by=$3, reviewed_at=$4, review_note=$5 WHERE id=$1
      RETURNING *`,[request.id,decision,staff.id,reviewedAt,reviewNote||null]);
    await audit(db,staff,`on_time_${decision}`,request.entry_id,{requestId:request.id,originalCheckedInAt:request.checked_in_at,requestedCheckedInAt:request.requested_checked_in_at,originalStatus:request.entry_status,reason:request.reason,reviewNote:reviewNote||null});
    return rows[0];
   });
   return res.status(200).json({request:result});
  }
  if(body.action==='createTeacher') {
   const name=String(body.name||'').trim();insist(name.length>0&&name.length<=120,'Enter a teacher name (up to 120 characters).');const id=randomUUID();
   const code=await transaction(pool,async db=>{const code=await allocateTeacherCode(db,codeSecret,body.code);await db.query("INSERT INTO kv_attendance.staff(id,name,role,code_lookup,code_hash) VALUES($1,$2,'teacher',$3,$4)",[id,name,lookupCode(code,codeSecret),hashCode(code)]);await audit(db,staff,'teacher_created',id,{name});return code;});
   return res.status(200).json({id,code});
  }
  const target=await teacher(pool,body.teacherId);
  if(body.action==='resetCode') {
   const code=await transaction(pool,async db=>{const code=await allocateTeacherCode(db,codeSecret,body.code);await lockTeacher(db,target.id);await db.query('UPDATE kv_attendance.staff SET code_lookup=$2,code_hash=$3 WHERE id=$1',[target.id,lookupCode(code,codeSecret),hashCode(code)]);await db.query('DELETE FROM kv_attendance.sessions WHERE staff_id=$1',[target.id]);await audit(db,staff,'code_reset',target.id,{});return code;});return res.status(200).json({code});
  }
  if(body.action==='setActive') {
   insist(typeof body.active==='boolean','Choose an active status.');await transaction(pool,async db=>{await lockTeacher(db,target.id);await db.query('UPDATE kv_attendance.staff SET active=$2 WHERE id=$1',[target.id,body.active]);await db.query('DELETE FROM kv_attendance.sessions WHERE staff_id=$1',[target.id]);await audit(db,staff,'active_changed',target.id,{active:body.active});});return res.status(200).json({ok:true});
  }
  if(body.action==='getTiming') {
   const versions=(await pool.query('SELECT id,effective_from::text FROM kv_attendance.schedule_versions WHERE teacher_id=$1 ORDER BY effective_from DESC',[target.id])).rows;
   for(const v of versions)v.days=(await pool.query('SELECT weekday,arrival,grace_minutes FROM kv_attendance.schedule_days WHERE version_id=$1 ORDER BY weekday',[v.id])).rows;
   const overrides=(await pool.query('SELECT *,day::text FROM kv_attendance.overrides WHERE teacher_id=$1 AND day>=$2 ORDER BY kv_attendance.overrides.day',[target.id,today])).rows;
   return res.status(200).json({versions,overrides});
  }
  if(body.action==='saveTiming') {
   const from=dateValue(body.effectiveFrom);insist(from>=today,'Schedule changes must start today or later.');const days=scheduleDays(body.days);
   await transaction(pool,async db=>{await lockTeacher(db,target.id);const old=(await db.query('SELECT v.effective_from::text,d.* FROM kv_attendance.schedule_versions v LEFT JOIN kv_attendance.schedule_days d ON d.version_id=v.id WHERE v.teacher_id=$1 AND v.effective_from=$2',[target.id,from])).rows;
    const {rows}=await db.query('INSERT INTO kv_attendance.schedule_versions(id,teacher_id,effective_from,created_by) VALUES($1,$2,$3,$4) ON CONFLICT(teacher_id,effective_from) DO UPDATE SET created_by=excluded.created_by RETURNING id',[randomUUID(),target.id,from,staff.id]);const id=rows[0].id;
    await db.query('DELETE FROM kv_attendance.schedule_days WHERE version_id=$1',[id]);for(const d of days)await db.query('INSERT INTO kv_attendance.schedule_days(version_id,weekday,arrival,grace_minutes) VALUES($1,$2,$3,$4)',[id,d.weekday,d.arrival,d.grace]);await audit(db,staff,'timing_saved',target.id,{effectiveFrom:from,before:old,days});
   });return res.status(200).json({ok:true});
  }
  if(body.action==='saveOverride') {
   const day=dateValue(body.day);insist(day>=today,'Overrides must be today or later.');insist(typeof body.dayOff==='boolean','Choose working day or day off.');const off=body.dayOff;const arrival=off?null:timeValue(body.arrival);const grace=off?null:graceValue(body.grace);const reason=String(body.reason||'').trim();insist(reason.length>0&&reason.length<=300,'Enter a reason (up to 300 characters).');
   await transaction(pool,async db=>{await lockTeacher(db,target.id);const before=(await db.query('SELECT * FROM kv_attendance.overrides WHERE teacher_id=$1 AND day=$2',[target.id,day])).rows[0]||null;await db.query(`INSERT INTO kv_attendance.overrides(id,teacher_id,day,day_off,arrival,grace_minutes,reason,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(teacher_id,day) DO UPDATE SET day_off=excluded.day_off,arrival=excluded.arrival,grace_minutes=excluded.grace_minutes,reason=excluded.reason,created_by=excluded.created_by`,[randomUUID(),target.id,day,off,arrival,grace,reason,staff.id]);await audit(db,staff,'override_saved',target.id,{before,day,dayOff:off,arrival,grace,reason});});return res.status(200).json({ok:true});
  }
  if(body.action==='deleteOverride') {
   const day=dateValue(body.day);insist(day>=today,'Past overrides cannot be deleted.');await transaction(pool,async db=>{await lockTeacher(db,target.id);const before=(await db.query('DELETE FROM kv_attendance.overrides WHERE teacher_id=$1 AND day=$2 RETURNING *',[target.id,day])).rows[0];if(before)await audit(db,staff,'override_deleted',target.id,{before});});return res.status(200).json({ok:true});
  }
  throw new PublicError('Unknown action.');
 }catch(error){if(!(error instanceof PublicError))console.error('Attendance request failed:',error.code||error.name);return res.status(error.status||500).json({error:error instanceof PublicError?error.message:'Attendance is unavailable. Please contact your administrator or retry shortly.'});}
}

}
export default createHandler();
