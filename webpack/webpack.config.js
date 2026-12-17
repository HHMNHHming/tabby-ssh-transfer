const path = require('path')

const EXTERNALS = [
    /^@angular\//,
    /^@ng-bootstrap\//,
    /^rxjs(\/|$)/,
    /^tabby-/,
    /^electron$/,
]

module.exports = {
    mode: 'production',
    target: 'node',
    devtool: false,
    entry: './src/index.ts',
    output: {
        path: path.resolve(__dirname, '..', 'dist'),
        filename: 'index.js',
        libraryTarget: 'commonjs2',
    },
    module: {
        rules: [
            {
                test: /\.ts$/,
                use: {
                    loader: 'ts-loader',
                    options: { configFile: path.resolve(__dirname, '..', 'tsconfig.json') },
                },
                exclude: /node_modules/,
            },
        ],
    },
    resolve: {
        extensions: ['.ts', '.js'],
        // ssh2 optionally loads cpu-features for CPU detection (inside try/catch).
        // It is a native addon that is not needed for the transfer protocol, so stub it out.
        alias: {
            'cpu-features': false,
        },
    },
    externals: [
        ({ request }, callback) => {
            // ssh2 optionally loads a native crypto addon; give up and use JS crypto if it is absent.
            if (request && /sshcrypto\.node$/.test(request)) {
                return callback(null, 'commonjs ' + request)
            }
            if (request && EXTERNALS.some(r => r.test(request))) {
                return callback(null, 'commonjs ' + request)
            }
            return callback()
        },
    ],
    node: {
        __dirname: false,
        __filename: false,
    },
    optimization: {
        minimize: false,
    },
}
