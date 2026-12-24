// The Rentals contract on Ethereum, as the Shop calls and reads it.
import { parseAbi } from "viem";

export const RENTALS_ABI = parseAbi([
  "function getAssetIndex(address _contractAddress, uint256 _tokenId, address _signer) view returns (uint256)",
  "function getSignerIndex(address _signer) view returns (uint256)",
  "function getContractIndex() view returns (uint256)",
  "function getRental(address _contractAddress, uint256 _tokenId) view returns (address lessor, address tenant, uint256 endDate)",
  "function claim(address[] _contractAddresses, uint256[] _tokenIds)",
  "function bumpAssetIndex(address _contractAddress, uint256 _tokenId)",
  "function acceptListing((address signer, address contractAddress, uint256 tokenId, uint256 expiration, uint256[3] indexes, uint256[] pricePerDay, uint256[] maxDays, uint256[] minDays, address target, bytes signature) _listing, address _operator, uint256 _conditionIndex, uint256 _rentalDays, bytes32 _fingerprint)",
]);
