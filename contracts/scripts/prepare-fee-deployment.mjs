// Unsigned and offline. A separate MetaMask confirmation is required for each creation.
import fs from 'node:fs';
import { ContractFactory, getAddress, keccak256, ZeroAddress } from 'ethers';

const [rawTreasury, ...rest] = process.argv.slice(2);
if (!/^0x[0-9a-fA-F]{40}$/.test(rawTreasury) || rest.length || rawTreasury === ZeroAddress ||
    getAddress(rawTreasury) !== rawTreasury) throw Error('Supply one checksummed public Sepolia fee address.');
const plans = [];
for (const [suffix,rate] of [['Collectibles',10000000000000n],['TokenFactory',10000000000000n],
                              ['Tips',100n],['MediaRewards',100n]]) {
  const name = 'ZiipaFee'+suffix;
  const artifact = JSON.parse(fs.readFileSync('artifacts/'+name+'.json','utf8'));
  const {data} = await new ContractFactory(artifact.abi,artifact.bytecode).getDeployTransaction(rawTreasury,rate);
  plans.push({name,transaction:{chainId:'0xaa36a7',data,value:'0x0'},expected_runtime_hash:keccak256(artifact.runtime)});
}
fs.mkdirSync('.local',{recursive:true});
fs.writeFileSync('.local/fee-deployment-11155111.json',JSON.stringify(plans,null,2),{flag:'wx'});
console.log('Saved unsigned Ethereum Sepolia plan. No transactions sent.');
