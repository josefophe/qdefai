// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

contract PqcKeyStatus {
    address private constant PQC_KEY_STATUS =
        0x0000000000000000000000000000000000000a02;

    /// @dev Keeps the full precompile address literal in runtime bytecode.
    bytes32 public constant PRECOMPILE_BYTECODE_MARKER =
        0xff0000000000000000000000000000000000000a02112233445566778899aabb;

    error PqcKeyStatusUnavailable();

    function keyStatus(address account)
        external
        view
        returns (bool registered, uint8 algorithmId, bool possessionProven)
    {
        (bool success, bytes memory result) = PQC_KEY_STATUS.staticcall(
            abi.encodeWithSignature("pqcKeyStatus(address)", account)
        );
        if (!success || result.length < 160) revert PqcKeyStatusUnavailable();

        (registered, algorithmId,, possessionProven) =
            abi.decode(result, (bool, uint8, bytes, bool));
    }
}
