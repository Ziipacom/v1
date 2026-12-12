// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {CollectiblesCore, TokenFactoryCore, TipsCore} from "./Ziipa.sol";
import {MediaRewardsCore} from "./ZiipaMediaRewards.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @notice Optional test contracts. No operator key, mutable rates, withdrawal or fee bypass.
/// Storage is written once in the constructor so runtime hashes can be pinned before deployment.
abstract contract TestFeePolicy {
    address payable public treasury;
    uint256 public rate;
    event FeePaid(address indexed payer, address indexed treasury, address indexed asset, uint256 amount);
    error InvalidPolicy();
    error IncorrectPayment();
    error FeeFailed();

    constructor(address payable recipient, uint256 charge, uint256 limit) {
        if ((block.chainid != 11155111 && block.chainid != 31337) ||
            recipient == address(0) || recipient == address(this) ||
            charge == 0 || charge > limit) revert InvalidPolicy();
        treasury = recipient;
        rate = charge;
    }

    function _pay(uint256 principal, uint256 fee) internal {
        if (msg.value != principal + fee) revert IncorrectPayment();
        if (fee == 0) return;
        (bool ok,) = treasury.call{value:fee}("");
        if (!ok) revert FeeFailed();
        emit FeePaid(msg.sender, treasury, address(0), fee);
    }
}

contract ZiipaFeeCollectibles is CollectiblesCore, TestFeePolicy {
    constructor(address payable recipient, uint256 weiPerMint) TestFeePolicy(recipient, weiPerMint, 0.001 ether) {}
    function mint(string calldata uri, uint96 royaltyBps) external payable nonReentrant returns (uint256) {
        uint256 id = _mintAsset(uri, royaltyBps);
        _pay(0, rate);
        return id;
    }
}

contract ZiipaFeeTokenFactory is TokenFactoryCore, TestFeePolicy, ReentrancyGuard {
    constructor(address payable recipient, uint256 weiPerTokenCreation) TestFeePolicy(recipient, weiPerTokenCreation, 0.001 ether) {}
    function createToken(string calldata name, string calldata symbol, uint256 supply, string calldata uri)
        external payable nonReentrant returns (address) {
        address token = _createToken(name, symbol, supply, uri);
        _pay(0, rate);
        return token;
    }
}

contract ZiipaFeeTips is TipsCore, TestFeePolicy {
    constructor(address payable recipient, uint256 bps) TestFeePolicy(recipient, bps, 500) {}
    function tipWithFee(address payable creator, address payable curator, uint16 curatorBps, uint256 principal)
        external payable nonReentrant {
        _pay(principal, principal * rate / 10000);
        _tip(creator, curator, curatorBps, principal);
    }
}

contract ZiipaFeeMediaRewards is MediaRewardsCore, TestFeePolicy {
    using SafeERC20 for IERC20;
    constructor(address payable recipient, uint256 bps) TestFeePolicy(recipient, bps, 500) {}
    function deposit(address token, uint256 amount) external nonReentrant {
        _deposit(token, amount);
        uint256 fee = amount * rate / 10000;
        if (fee == 0) return;
        IERC20 asset = IERC20(token);
        uint256 beforeBalance = asset.balanceOf(treasury);
        uint256 beforeOwner = asset.balanceOf(msg.sender);
        asset.safeTransferFrom(msg.sender, treasury, fee);
        if (asset.balanceOf(treasury) != beforeBalance + fee ||
            asset.balanceOf(msg.sender) + fee != beforeOwner ||
            asset.balanceOf(address(this)) < totalAccounted[token]) revert FeeFailed();
        emit FeePaid(msg.sender, treasury, token, fee);
    }
}
