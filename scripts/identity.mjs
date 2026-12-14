import {Keypair} from '@stellar/stellar-sdk'
import {mkdirSync,readFileSync,writeFileSync,existsSync} from 'node:fs'
const folder = new URL('./.keys/',import.meta.url)
const file = new URL('testnet.json',folder)
export function identity(create=false) {
  if (!existsSync(file) && create) {
    mkdirSync(folder,{recursive:true,mode:0o700})
    const keys = Object.fromEntries(['cfo','agent','merchant'].map(role=>[role,Keypair.random().secret()]))
    writeFileSync(file,JSON.stringify(keys),{mode:0o600,flag:'wx'})
  }
  const {cfo,agent,merchant} = JSON.parse(readFileSync(file,'utf8'))
  return {cfo:Keypair.fromSecret(cfo),agent:Keypair.fromSecret(agent),merchant:Keypair.fromSecret(merchant)}
}
