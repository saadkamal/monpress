import { ownerRequest } from './site-owner.ts'

const { url, token } = await ownerRequest('login')
url.searchParams.set('token', token)
console.log(url.href)
