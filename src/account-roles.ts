import type {Pool} from 'pg';
import {randomBytes,scryptSync} from 'node:crypto';
import {validateAccessPin} from './access-pin.ts';
import {encryptCredential} from './credentials.ts';

export type AccountRole='admin'|'advisor';
const ACCOUNT_LOCK=724061;

export function initialAccountRole(account:{username:string,name:string,role?:string}):AccountRole{
  const normalize=(value:string)=>value.normalize('NFD').replace(/[\u0300-\u036f]/g,'').trim().toLowerCase();
  const identities=[normalize(account.username),normalize(account.name).split(/\s+/)[0]];
  if(identities.some(value=>['evelyn','eve','stefany'].includes(value)))return 'admin';
  if(identities.some(value=>['ada','chrys','chrystel'].includes(value)))return 'advisor';
  return account.role==='admin'?'admin':'advisor';
}

export async function initializeAccountRoles(pool:Pool,legacyAdminHash:string){
  const db=await pool.connect();
  try{
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock($1)',[ACCOUNT_LOCK]);
    const migration=await db.query('SELECT version FROM schema_migrations WHERE version=6');
    if(migration.rowCount){await db.query('COMMIT');return;}
    const accounts=(await db.query('SELECT username,name,role FROM advisor_accounts')).rows;
    for(const account of accounts){
      const role=initialAccountRole(account);
      if(role!==account.role)await db.query('UPDATE advisor_accounts SET role=$2,revision=revision+1 WHERE username=$1',[account.username,role]);
    }
    if(legacyAdminHash){
      await db.query("INSERT INTO advisor_accounts(username,name,password_hash,active,role) VALUES('stefany','Stefany',$1,true,'admin') ON CONFLICT(username) DO NOTHING",[legacyAdminHash]);
    }
    await db.query("DELETE FROM app_sessions WHERE username IS NULL AND role='admin'");
    await db.query('INSERT INTO schema_migrations(version) VALUES(6)');
    await db.query('COMMIT');
  }catch(error){await db.query('ROLLBACK');throw error;}
  finally{db.release();}
}

export async function accountLoginIdentity(pool:Pool|null,username:any,legacyRole:any,legacyHash:string){
  const normalized=String(username||'').trim().toLowerCase();
  const loginUsername=normalized||(legacyRole==='admin'?'stefany':'');
  if(pool){
    if(!loginUsername)return null;
    const row=(await pool.query('SELECT * FROM advisor_accounts WHERE username=$1 AND active=true',[loginUsername])).rows[0];
    if(!row||!['admin','advisor'].includes(row.role))return null;
    return {role:row.role as AccountRole,account:row.name+' ('+row.username+')',username:row.username,revision:row.revision,passwordHash:row.password_hash};
  }
  if(!normalized&&legacyRole==='admin')return {role:'admin' as AccountRole,account:'administrador',username:undefined,revision:undefined,passwordHash:legacyHash};
  return null;
}

export function accountSettings(input:any,previous?:any){
  const username=String(input.username||'').trim().toLowerCase();
  const name=String(input.name||'').trim();
  if(!/^[a-z0-9._-]{3,60}$/.test(username)||!name||name.length>120)throw Error('Indica un usuario válido y un nombre de hasta 120 caracteres');
  const role=input.role??previous?.role??'advisor';
  if(!['admin','advisor'].includes(role))throw Error('Selecciona un rol válido');
  if(previous&&input.revision!==undefined&&input.revision!==previous.revision)throw Error('La cuenta cambió. Actualiza la lista de usuarios.');
  if(input.password)validateAccessPin(input.password);
  if(!previous&&!input.password)throw Error('Define un PIN para el nuevo usuario');
  return {username,name,role,active:input.active!==false};
}

export async function saveAccount(pool:Pool,input:any){
  const db=await pool.connect();
  try{
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock($1)',[ACCOUNT_LOCK]);
    const username=String(input.username||'').trim().toLowerCase();
    const previous=(await db.query('SELECT username,role,active,revision FROM advisor_accounts WHERE username=$1',[username])).rows[0];
    const settings=accountSettings(input,previous);
    if(previous?.role==='admin'&&previous.active&&(settings.role!=='admin'||!settings.active)){
      const remaining=await db.query("SELECT username FROM advisor_accounts WHERE role='admin' AND active=true AND username<>$1",[username]);
      if(!remaining.rowCount)throw Error('Debe quedar al menos un administrador activo');
    }
    let passwordHash='',encrypted:string|null=null;
    if(input.password){
      const salt=randomBytes(24).toString('hex');
      passwordHash=salt+':'+scryptSync(input.password,salt,64).toString('hex');
      encrypted=encryptCredential(input.password);
    }
    await db.query("INSERT INTO advisor_accounts(username,name,password_hash,active,role,credential_cipher) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(username) DO UPDATE SET name=EXCLUDED.name,password_hash=CASE WHEN EXCLUDED.password_hash='' THEN advisor_accounts.password_hash ELSE EXCLUDED.password_hash END,active=EXCLUDED.active,role=EXCLUDED.role,revision=advisor_accounts.revision+1,credential_cipher=COALESCE(EXCLUDED.credential_cipher,advisor_accounts.credential_cipher)",[settings.username,settings.name,passwordHash,settings.active,settings.role,encrypted]);
    await db.query('DELETE FROM app_sessions WHERE username=$1',[settings.username]);
    await db.query('COMMIT');
  }catch(error){await db.query('ROLLBACK');throw error;}
  finally{db.release();}
}

export async function deleteAccount(pool:Pool,username:string){
  const db=await pool.connect();
  try{
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock($1)',[ACCOUNT_LOCK]);
    const previous=(await db.query('SELECT role,active FROM advisor_accounts WHERE username=$1',[username])).rows[0];
    if(!previous)throw Error('Cuenta inexistente');
    if(previous.role==='admin'&&previous.active){
      const remaining=await db.query("SELECT username FROM advisor_accounts WHERE role='admin' AND active=true AND username<>$1",[username]);
      if(!remaining.rowCount)throw Error('Debe quedar al menos un administrador activo');
    }
    await db.query('DELETE FROM app_sessions WHERE username=$1',[username]);
    await db.query('DELETE FROM advisor_accounts WHERE username=$1',[username]);
    await db.query('COMMIT');
  }catch(error){await db.query('ROLLBACK');throw error;}
  finally{db.release();}
}
